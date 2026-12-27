import { parseArgs } from "node:util";

import { runChecks } from "./checks.mjs";
import { formatReport } from "./format.mjs";
import { apiRoot } from "./http.mjs";

export const USAGE = `malibu-probe — local compatibility self-tester for OpenAI- and Anthropic-compatible endpoints

Usage:
  malibu-probe --base-url <url> --model <id> [--api-key <key>] [options]

Options:
  --base-url <url>          Provider base URL (https://host or https://host/v1)
  --model <id>              Model id to test (must be listed by GET /v1/models)
  --api-key <key>           API key; alternatively set MALIBU_PROBE_API_KEY or OPENAI_API_KEY
  --vision                  Also run the optional vision check (inline base64 PNG)
  --anthropic               Also run the optional Anthropic POST /v1/messages check
  --anthropic-auth <mode>   Auth for /v1/messages: x-api-key (default), bearer or both
  --timeout <ms>            Per-request timeout in milliseconds (default: 60000)
  -h, --help                Show this help

Checks (required):
  models                 GET /v1/models lists the model
  chat.completion        Non-streaming POST /v1/chat/completions
  chat.stream            Streaming SSE with stream_options.include_usage, clean finish_reason and usage
  tools                  Tool calling returns valid JSON arguments
  tool_choice.none       tool_choice "none" returns no tool_calls
  response_format.json   response_format json_object returns a valid JSON object
  reasoning_effort.none  reasoning_effort "none" produces no reasoning leakage

Exit codes: 0 all executed checks passed, 1 at least one check failed, 2 usage error.
The API key is never printed.`;

const AUTH_MODES = new Set(["x-api-key", "bearer", "both"]);

/**
 * Parse CLI arguments and resolve the probe context.
 * Throws an Error for usage problems (callers map that to exit code 2).
 */
export function parseCliArgs(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "base-url": { type: "string" },
      model: { type: "string" },
      "api-key": { type: "string" },
      vision: { type: "boolean", default: false },
      anthropic: { type: "boolean", default: false },
      "anthropic-auth": { type: "string", default: "x-api-key" },
      timeout: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    return { help: true };
  }

  const baseUrl = values["base-url"];
  const model = values.model;
  if (!baseUrl) {
    throw new Error("--base-url is required");
  }
  if (!model) {
    throw new Error("--model is required");
  }
  const apiKey = values["api-key"] ?? env.MALIBU_PROBE_API_KEY ?? env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "missing API key: pass --api-key or set MALIBU_PROBE_API_KEY or OPENAI_API_KEY",
    );
  }

  const anthropicAuth = values["anthropic-auth"];
  if (!AUTH_MODES.has(anthropicAuth)) {
    throw new Error(
      `invalid --anthropic-auth ${JSON.stringify(anthropicAuth)} (expected x-api-key, bearer or both)`,
    );
  }

  let timeoutMs = 60000;
  if (values.timeout !== undefined) {
    const parsed = Number(values.timeout);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(`invalid --timeout ${JSON.stringify(values.timeout)} (expected positive milliseconds)`);
    }
    timeoutMs = parsed;
  }

  const rootUrl = apiRoot(baseUrl);
  return {
    help: false,
    ctx: {
      rootUrl,
      model,
      apiKey,
      vision: values.vision === true,
      anthropic: values.anthropic === true,
      anthropicAuth,
      timeoutMs,
    },
  };
}

/**
 * CLI entry point. Returns `{ exitCode, stdout, stderr }` without touching the
 * process streams so tests can call it directly or spawn the bin script.
 */
export async function main(argv, env = process.env) {
  let parsed;
  try {
    parsed = parseCliArgs(argv, env);
  } catch (error) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `Error: ${error.message}\n\n${USAGE}\n`,
    };
  }
  if (parsed.help) {
    return { exitCode: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  const results = await runChecks(parsed.ctx);
  const report = formatReport(results, parsed.ctx);
  const anyFailed = results.some((result) => !result.passed);
  return { exitCode: anyFailed ? 1 : 0, stdout: report, stderr: "" };
}
