import { createInterface } from "node:readline";

import { createServer } from "./server.js";

const DEFAULT_BASE_URL = "https://exchange.malibu.tech";

const baseUrl =
  process.env["MALIBU_EXCHANGE_BASE_URL"]?.trim() || DEFAULT_BASE_URL;
const server = createServer({ baseUrl });

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });

input.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  server
    .handleMessage(parsed)
    .then((response) => {
      if (response !== null) send(response);
    })
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`malibu-exchange-mcp: ${message}\n`);
    });
});

input.on("error", (error) => {
  process.stderr.write(`malibu-exchange-mcp: stdin error: ${error.message}\n`);
  process.exitCode = 1;
});
