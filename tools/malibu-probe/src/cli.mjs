import { parseArgs } from "node:util";

import { runChecks } from "./checks.mjs";
import { formatReport } from "./format.mjs";
import { apiRoot } from "./http.mjs";

export const VERSION = "0.1.0";

export const USAGE = `malibu-probe — local compatibility self-tester for OpenAI- and Anthropic-compatible endpoints

Usage:
  malibu-probe --base-url <url> --model <id> [--api-key <key>] [options]

Options:
  --base-url <url>          Provider base URL (https://host or https://host/v1)
  --model <id>              Model id to test (must be listed by GET /v1/models)
  --api-key <key>           API key; alternatively set MALIBU_PROBE_API_KEY or OPENAI_API_KEY
  --vision                  Also run the optional vision check (inline base64 PNG)
  --anthropic               Also run the optional Anthropic POST /v1/messages check
  --check-anthropic         Also run all Anthropic /v1/messages checks: plain, streaming and tool calls
  --anthropic-auth <mode>   Auth for /v1/messages: x-api-key (default), bearer or both
  --check-cache-report      Also run the optional prompt-cache reporting check (A,A,B,B,A cache_salt sequence)
  --timeout <ms>            Per-request timeout in milliseconds (default: 60000)
  --describe                Print machine-readable JSON describing flags, types, defaults, exit codes and output fields
  -h, --help                Show this help

Checks (required):
  models                 GET /v1/models lists the model
  chat.completion        Non-streaming POST /v1/chat/completions
  chat.stream            Streaming SSE with stream_options.include_usage, clean finish_reason and usage
  tools                  Tool calling returns valid JSON arguments
  tool_choice.none       tool_choice "none" returns no tool_calls
  response_format.json   response_format json_object returns a valid JSON object
  reasoning_effort.none  reasoning_effort "none" produces no reasoning leakage

Optional checks:
  vision                 --vision: inline base64 PNG image input is accepted
  anthropic.messages     --anthropic or --check-anthropic: Anthropic POST /v1/messages works
  anthropic.stream       --check-anthropic: streaming events arrive in the documented order, with usage
  anthropic.tools        --check-anthropic: a tool_use block has an id, a name and the required input
  anthropic.tools.stream --check-anthropic: the same tool call, streamed as input_json_delta parts
  cache.report           --check-cache-report: every response reports in-bounds cached_tokens; fresh cache_salt values isolate the cache

Exit codes: 0 all executed checks passed, 1 at least one check failed, 2 usage error.
The API key is never printed.`;

const AUTH_MODES = new Set(["x-api-key", "bearer", "both"]);

const CLI_OPTIONS = {
  "base-url": { type: "string" },
  model: { type: "string" },
  "api-key": { type: "string" },
  vision: { type: "boolean", default: false },
  anthropic: { type: "boolean", default: false },
  "check-anthropic": { type: "boolean", default: false },
  "anthropic-auth": { type: "string", default: "x-api-key" },
  "check-cache-report": { type: "boolean", default: false },
  timeout: { type: "string" },
  describe: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
};

/** Every flag name accepted by parseArgs; tests assert parity with DESCRIBE.options. */
export const CLI_OPTION_NAMES = Object.keys(CLI_OPTIONS);

/** Machine-readable CLI description printed by --describe (no network access, no API key). */
export const DESCRIBE = {
  name: "malibu-probe",
  version: VERSION,
  description:
    "Local compatibility self-tester for OpenAI- and Anthropic-compatible inference endpoints",
  usage: "malibu-probe --base-url <url> --model <id> [--api-key <key>] [options]",
  exitCodes: {
    "0": "all executed checks passed",
    "1": "at least one check failed",
    "2": "usage error",
  },
  environment: [
    { name: "MALIBU_PROBE_API_KEY", description: "API key fallback when --api-key is omitted" },
    {
      name: "OPENAI_API_KEY",
      description: "API key fallback when --api-key and MALIBU_PROBE_API_KEY are omitted",
    },
  ],
  options: [
    {
      name: "base-url",
      flag: "--base-url",
      type: "string",
      required: true,
      default: null,
      description: "Provider base URL (https://host or https://host/v1)",
    },
    {
      name: "model",
      flag: "--model",
      type: "string",
      required: true,
      default: null,
      description: "Model id to test (must be listed by GET /v1/models)",
    },
    {
      name: "api-key",
      flag: "--api-key",
      type: "string",
      required: false,
      default: null,
      description:
        "API key; alternatively set MALIBU_PROBE_API_KEY or OPENAI_API_KEY. Never printed.",
    },
    {
      name: "vision",
      flag: "--vision",
      type: "boolean",
      required: false,
      default: false,
      description: "Also run the optional vision check (inline base64 PNG)",
    },
    {
      name: "anthropic",
      flag: "--anthropic",
      type: "boolean",
      required: false,
      default: false,
      description: "Also run the optional Anthropic POST /v1/messages check",
    },
    {
      name: "check-anthropic",
      flag: "--check-anthropic",
      type: "boolean",
      required: false,
      default: false,
      description:
        "Also run all Anthropic /v1/messages checks: plain, streaming and tool calls (includes the --anthropic check)",
    },
    {
      name: "anthropic-auth",
      flag: "--anthropic-auth",
      type: "string",
      required: false,
      default: "x-api-key",
      enum: ["x-api-key", "bearer", "both"],
      description: "Auth for /v1/messages: x-api-key (default), bearer or both",
    },
    {
      name: "check-cache-report",
      flag: "--check-cache-report",
      type: "boolean",
      required: false,
      default: false,
      description:
        "Also run the optional prompt-cache reporting check (5 calls with fresh 256-bit cache_salt values in order A,A,B,B,A)",
    },
    {
      name: "timeout",
      flag: "--timeout",
      type: "integer",
      required: false,
      default: 60000,
      unit: "milliseconds",
      description: "Per-request timeout in milliseconds",
    },
    {
      name: "describe",
      flag: "--describe",
      type: "boolean",
      required: false,
      default: false,
      description:
        "Print this JSON description and exit 0 without network access or an API key",
    },
    {
      name: "help",
      flag: "--help",
      short: "-h",
      type: "boolean",
      required: false,
      default: false,
      description: "Show help",
    },
  ],
  checks: {
    required: [
      { name: "models", description: "GET /v1/models lists the model" },
      {
        name: "chat.completion",
        description: "Non-streaming POST /v1/chat/completions returns content and finish_reason",
      },
      {
        name: "chat.stream",
        description:
          "Streaming SSE with stream_options.include_usage, clean finish_reason and usage",
      },
      {
        name: "tools",
        description: "Tool calling returns tool_calls with valid JSON arguments",
      },
      {
        name: "tool_choice.none",
        description: 'tool_choice "none" returns no tool_calls',
      },
      {
        name: "response_format.json",
        description: "response_format json_object returns a valid JSON object",
      },
      {
        name: "reasoning_effort.none",
        description: 'reasoning_effort "none" produces no reasoning leakage',
      },
    ],
    optional: [
      {
        name: "vision",
        flag: "--vision",
        description: "Inline base64 PNG image input is accepted and answered",
      },
      {
        name: "anthropic.messages",
        flag: "--anthropic",
        description: "Anthropic POST /v1/messages returns a message with text and token usage (also run by --check-anthropic)",
      },
      {
        name: "anthropic.stream",
        flag: "--check-anthropic",
        description:
          "Streaming POST /v1/messages sends message_start, content blocks, message_delta and message_stop in order, with text and token usage",
      },
      {
        name: "anthropic.tools",
        flag: "--check-anthropic",
        description: "POST /v1/messages returns a tool_use block with an id, a name, the required input and stop_reason tool_use",
      },
      {
        name: "anthropic.tools.stream",
        flag: "--check-anthropic",
        description: "The same tool call as a stream whose input_json_delta parts join into valid JSON",
      },
      {
        name: "cache.report",
        flag: "--check-cache-report",
        description:
          "5 identical calls with fresh cache_salt values (A,A,B,B,A) report explicit in-bounds cached_tokens and no cross-salt cache hits",
      },
    ],
  },
  output: {
    format: "text",
    fields: [
      { name: "Check", description: "name of the executed check" },
      { name: "Result", description: "PASS or FAIL" },
      {
        name: "TTFT (ms)",
        description: "time to first streamed content delta in milliseconds, or - when not measured",
      },
      {
        name: "tok/s",
        description: "approximate decode throughput in tokens per second, or - when not measured",
      },
      {
        name: "Details",
        description:
          "short human-readable summary; API keys, cache salts and completion text are never printed",
      },
    ],
    summary: "<passed> passed, <failed> failed",
  },
};

/**
 * Parse CLI arguments and resolve the probe context.
 * Throws an Error for usage problems (callers map that to exit code 2).
 */
export function parseCliArgs(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: CLI_OPTIONS,
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    return { help: true, describe: false };
  }
  if (values.describe) {
    return { help: false, describe: true };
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
    describe: false,
    ctx: {
      rootUrl,
      model,
      apiKey,
      vision: values.vision === true,
      anthropic: values.anthropic === true,
      checkAnthropic: values["check-anthropic"] === true,
      anthropicAuth,
      checkCacheReport: values["check-cache-report"] === true,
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
  if (parsed.describe) {
    return { exitCode: 0, stdout: `${JSON.stringify(DESCRIBE, null, 2)}\n`, stderr: "" };
  }
  const results = await runChecks(parsed.ctx);
  const report = formatReport(results, parsed.ctx);
  const anyFailed = results.some((result) => !result.passed);
  return { exitCode: anyFailed ? 1 : 0, stdout: report, stderr: "" };
}
