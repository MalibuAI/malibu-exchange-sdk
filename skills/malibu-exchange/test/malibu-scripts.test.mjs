import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(here, "..");
const repoRoot = path.resolve(skillDir, "../..");
const bashHelper = path.join(skillDir, "scripts", "malibu.sh");
const verifier = path.join(skillDir, "scripts", "verify-receipt.mjs");

const vectors = JSON.parse(
  fs.readFileSync(path.join(repoRoot, "vectors", "receipt-v1.json"), "utf8"),
);
const KEY = "skill-test-key-123";
const JOB_ID = JSON.parse(
  Buffer.from(vectors.receipts[0].core_env.raw_jcs_b64, "base64url").toString("utf8"),
).job_id;
const keysDocument = {
  keys: [
    {
      kid: vectors.keys.exchange_kid,
      purpose: "receipt",
      pubkey_b64: vectors.keys.exchange_pub_b64,
      status: "active",
      not_before_ms: 0,
      not_after_ms: null,
      revoked_at_ms: null,
      compromised_at_ms: null,
    },
  ],
};

function findBash() {
  const candidates = [
    process.env.MALIBU_TEST_BASH,
    process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : null,
    "bash",
  ].filter(Boolean);
  for (const candidate of candidates) {
    const result = spawnSync(candidate, ["-c", "echo ok"], { encoding: "utf8" });
    if (result.status === 0 && result.stdout.trim() === "ok") {
      return candidate;
    }
  }
  return null;
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "malibu-skill-"));
}

function runHelper(bash, args, env = {}) {
  const merged = { ...process.env };
  delete merged.MALIBU_API_KEY;
  delete merged.MALIBU_BASE_URL;
  return new Promise((resolve, reject) => {
    const child = spawn(bash, [bashHelper, ...args], {
      env: { ...merged, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

function startMockExchange() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = null;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    const send = (status, payload) => {
      const text = typeof payload === "string" ? payload : JSON.stringify(payload);
      res.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
      });
      res.end(text);
    };
    const requireAuth = () => {
      if (req.headers.authorization !== `Bearer ${KEY}`) {
        send(401, { error: { code: "unauthorized", message: "missing or invalid bearer token" } });
        return false;
      }
      return true;
    };

    if (req.method === "GET" && req.url === "/v1/models") {
      send(200, { object: "list", data: [{ id: "deepseek-v4.1-flash-1214", object: "model" }] });
      return;
    }
    if (req.method === "GET" && req.url === "/v1/exchange/markets") {
      send(200, { markets: [] });
      return;
    }
    if (req.method === "GET" && req.url.startsWith("/v1/exchange/offers?model=")) {
      const model = decodeURIComponent(req.url.slice("/v1/exchange/offers?model=".length));
      send(200, [{ offer_id: "offer-free", model_id: model, is_free: true }]);
      return;
    }
    if (req.method === "GET" && req.url === "/v1/exchange/.well-known/keys.json") {
      send(200, keysDocument);
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (!requireAuth()) {
        return;
      }
      if (req.headers["x-ce-free-only"] !== "true") {
        send(400, { error: { code: "free_only_required", message: "missing X-CE-Free-Only" } });
        return;
      }
      send(200, {
        id: "chatcmpl-skill",
        object: "chat.completion",
        choices: [
          { index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      });
      return;
    }
    if (
      req.method === "GET" &&
      req.url === `/v1/exchange/receipts/${encodeURIComponent(JOB_ID)}`
    ) {
      if (!requireAuth()) {
        return;
      }
      send(200, vectors.receipts[0]);
      return;
    }
    send(404, { error: { code: "not_found", message: `unexpected ${req.method} ${req.url}` } });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test("offline verifier validates golden receipts and rejects tampered bundles", () => {
  const dir = makeTempDir();
  try {
    const keysPath = path.join(dir, "keys.json");
    fs.writeFileSync(keysPath, JSON.stringify(keysDocument));
    for (const receipt of vectors.receipts) {
      const bundlePath = path.join(dir, "bundle.json");
      fs.writeFileSync(bundlePath, JSON.stringify(receipt));
      const result = spawnSync(process.execPath, [verifier, bundlePath, "--keys", keysPath], {
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const summary = JSON.parse(result.stdout);
      const core = JSON.parse(
        Buffer.from(receipt.core_env.raw_jcs_b64, "base64url").toString("utf8"),
      );
      assert.equal(summary.valid, true);
      assert.equal(summary.job_id, core.job_id);
      assert.equal(summary.buyer_debit_nanos, core.charge.buyer_debit_nanos);
      assert.match(summary.core_sha256, /^[0-9a-f]{64}$/);
    }

    const tampered = structuredClone(vectors.receipts[0]);
    const sig = tampered.core_env.sig_b64;
    tampered.core_env.sig_b64 = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
    const badPath = path.join(dir, "tampered.json");
    fs.writeFileSync(badPath, JSON.stringify(tampered));
    const invalid = spawnSync(process.execPath, [verifier, badPath, "--keys", keysPath], {
      encoding: "utf8",
    });
    assert.equal(invalid.status, 1, invalid.stdout + invalid.stderr);
    const failed = JSON.parse(invalid.stdout);
    assert.equal(failed.valid, false);
    assert.equal(failed.code, "bad_signature");

    const usage = spawnSync(process.execPath, [verifier], { encoding: "utf8" });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /bundle path is required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("helper public lookups, free-tier chat and receipt verification work end to end", async (t) => {
  const bash = findBash();
  if (!bash) {
    t.skip("bash is not available on this machine");
    return;
  }
  const server = await startMockExchange();
  const dir = makeTempDir();
  try {
    const base = { MALIBU_BASE_URL: server.url };

    const models = await runHelper(bash, ["models"], base);
    assert.equal(models.status, 0, models.stderr);
    assert.equal(JSON.parse(models.stdout).data[0].id, "deepseek-v4.1-flash-1214");
    assert.equal(server.requests.find((request) => request.url === "/v1/models").headers.authorization, undefined);

    const offers = await runHelper(bash, ["offers", "deepseek-v4.1-flash-1214"], base);
    assert.equal(offers.status, 0, offers.stderr);
    assert.equal(JSON.parse(offers.stdout)[0].offer_id, "offer-free");
    assert.equal(JSON.parse(offers.stdout)[0].model_id, "deepseek-v4.1-flash-1214");

    const noKey = await runHelper(bash, ["free", "deepseek-v4.1-flash-1214", "Reply OK"], base);
    assert.equal(noKey.status, 2);
    assert.match(noKey.stderr, /MALIBU_API_KEY is not set/);

    const free = await runHelper(bash, ["free", "deepseek-v4.1-flash-1214", "Reply", "OK"], {
      ...base,
      MALIBU_API_KEY: KEY,
    });
    assert.equal(free.status, 0, free.stdout + free.stderr);
    assert.ok(!free.stdout.includes(KEY), "API key must not appear in output");
    const chat = server.requests.find((request) => request.url === "/v1/chat/completions");
    assert.equal(chat.headers.authorization, `Bearer ${KEY}`);
    assert.equal(chat.headers["x-ce-free-only"], "true");
    assert.equal(chat.body.model, "deepseek-v4.1-flash-1214");
    assert.equal(chat.body.messages[0].content, "Reply OK");
    assert.equal(chat.body.stream, false);

    const receipt = await runHelper(bash, ["receipt", JOB_ID], { ...base, MALIBU_API_KEY: KEY });
    assert.equal(receipt.status, 0, receipt.stdout + receipt.stderr);
    const summary = JSON.parse(receipt.stdout);
    assert.equal(summary.valid, true);
    assert.equal(summary.job_id, JOB_ID);
    const receiptRequest = server.requests.find(
      (request) => request.url === `/v1/exchange/receipts/${encodeURIComponent(JOB_ID)}`,
    );
    assert.equal(receiptRequest.headers.authorization, `Bearer ${KEY}`);
    const keysRequest = server.requests.find(
      (request) => request.url === "/v1/exchange/.well-known/keys.json",
    );
    assert.equal(
      keysRequest.headers.authorization,
      undefined,
      "public key fetch must not send credentials",
    );

    const bundlePath = path.join(dir, "bundle.json");
    const keysPath = path.join(dir, "keys.json");
    fs.writeFileSync(bundlePath, JSON.stringify(vectors.receipts[0]));
    fs.writeFileSync(keysPath, JSON.stringify(keysDocument));
    const local = await runHelper(bash, ["verify", bundlePath, "--keys", keysPath], {
      MALIBU_BASE_URL: "http://127.0.0.1:1",
    });
    assert.equal(local.status, 0, local.stdout + local.stderr);
    assert.equal(JSON.parse(local.stdout).valid, true);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("helper passes the bearer token to curl via `-K -` stdin and never in argv", async (t) => {
  const bash = findBash();
  if (!bash) {
    t.skip("bash is not available on this machine");
    return;
  }
  const dir = makeTempDir();
  try {
    const argsLog = path.join(dir, "args.log");
    const stdinLog = path.join(dir, "stdin.log");
    // Exported bash function shim: wins over PATH on every platform (including
    // Git Bash, which prepends /usr/bin to PATH under Node).
    const bootstrap = `curl() {
  printf '%s\\n' "$@" >> "$FAKE_CURL_ARGS"
  cat >> "$FAKE_CURL_STDIN"
  printf '%s' '{"choices":[{"message":{"role":"assistant","content":"OK"}}]}'
}
export -f curl
exec bash "$0" "$@"
`;
    const merged = { ...process.env };
    delete merged.MALIBU_API_KEY;
    delete merged.MALIBU_BASE_URL;
    const result = await new Promise((resolve, reject) => {
      const child = spawn(
        bash,
        ["-c", bootstrap, bashHelper, "free", "deepseek-v4.1-flash-1214", "Reply OK"],
        {
          env: {
            ...merged,
            MALIBU_API_KEY: KEY,
            MALIBU_BASE_URL: "https://exchange.invalid",
            FAKE_CURL_ARGS: argsLog,
            FAKE_CURL_STDIN: stdinLog,
          },
        },
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ status: code, stdout, stderr }));
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(!result.stdout.includes(KEY), "API key must not appear in output");

    const args = fs.readFileSync(argsLog, "utf8");
    const stdin = fs.readFileSync(stdinLog, "utf8");
    const argLines = args.split(/\r?\n/);
    assert.ok(argLines.includes("-K"), `curl was not invoked with -K:\n${args}`);
    assert.ok(argLines.includes("-"), `curl config did not read stdin:\n${args}`);
    assert.ok(!args.includes(KEY), `API key leaked into curl argv:\n${args}`);
    assert.ok(
      stdin.includes(`header = "Authorization: Bearer ${KEY}"`),
      `Authorization header was not passed on stdin:\n${stdin}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
