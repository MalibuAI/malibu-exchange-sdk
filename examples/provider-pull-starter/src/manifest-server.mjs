import fs from "node:fs";
import http from "node:http";
import https from "node:https";

function sendJson(res, status, body) {
  const payload = `${JSON.stringify(body)}\n`;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

/** HTTP request handler serving /offers.json (fresh read on every request). */
export function createManifestRequestHandler({ manifestPath }) {
  return (req, res) => {
    let url;
    try {
      url = new URL(req.url, "http://localhost");
    } catch {
      sendJson(res, 400, { error: "bad_request" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/offers.json") {
      let data;
      try {
        data = fs.readFileSync(manifestPath, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") {
          sendJson(res, 503, { error: "manifest_not_ready" });
          return;
        }
        sendJson(res, 500, { error: "manifest_read_error" });
        return;
      }
      try {
        JSON.parse(data);
      } catch {
        sendJson(res, 500, { error: "manifest_invalid_json" });
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(data),
        "Cache-Control": "no-store",
      });
      res.end(data);
      return;
    }
    if (req.method !== "GET") {
      sendJson(res, 405, { error: "method_not_allowed" });
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  };
}

/**
 * Start the minimal manifest server. Uses HTTPS when server.tls is configured;
 * refuses to start without TLS unless server.allow_insecure_http is true
 * (local testing only).
 */
export function startManifestServer({ config, manifestPath, host, port }) {
  const serverConfig = config.server;
  const useTls = serverConfig.tls !== null && serverConfig.tls !== undefined;
  if (!useTls && serverConfig.allow_insecure_http !== true) {
    throw new Error(
      "TLS is required: configure server.tls.cert_path and server.tls.key_path (or set server.allow_insecure_http=true for local testing only)",
    );
  }
  const file = manifestPath ?? config.provider.manifest_path;
  const handler = createManifestRequestHandler({ manifestPath: file });
  let server;
  if (useTls) {
    let cert;
    let key;
    try {
      cert = fs.readFileSync(serverConfig.tls.cert_path);
      key = fs.readFileSync(serverConfig.tls.key_path);
    } catch (error) {
      throw new Error(`cannot read TLS cert/key: ${error.message}`);
    }
    server = https.createServer({ cert, key }, handler);
  } else {
    server = http.createServer(handler);
  }
  const listenHost = host ?? serverConfig.host;
  const listenPort = port ?? serverConfig.port;
  return new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(listenPort, listenHost, () => {
      server.removeListener("error", onError);
      const address = server.address();
      const actualPort = typeof address === "object" && address !== null ? address.port : listenPort;
      const scheme = useTls ? "https" : "http";
      resolve({
        server,
        url: `${scheme}://${listenHost}:${actualPort}/offers.json`,
        port: actualPort,
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.close((error) => (error ? closeReject(error) : closeResolve()));
          }),
      });
    });
  });
}
