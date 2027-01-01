import { parseArgs } from "node:util";

import { DEFAULT_BASE_URL, DEFAULT_PROMPTS, parseUsdToNanos, runBenchmark } from "./bench.mjs";
import { CACHE_STATUSES, isCacheFailure } from "./cache.mjs";
import { CACHE_COLUMNS, formatReport } from "./format.mjs";

export const VERSION = "0.1.0";

/** Spend cap applied when neither --max-usd nor --no-cap is given. */
export const DEFAULT_MAX_USD = "0.50";

export const USAGE = `malibu-bench - benchmark live Malibu Exchange offers side by side

Usage:
  MALIBU_API_KEY=<key> malibu-bench --model <id> [options]

Options:
  --base-url <url>     Exchange base URL (default: ${DEFAULT_BASE_URL})
  --model <id>         Model id to benchmark (required)
  --offer <id>         Benchmark only this offer id (pinned with X-CE-Pin-Offer)
  --free-only          Benchmark only ready offers with is_free=true
  --runs <n>           Requests per offer, or cold and warm pairs with --check-cache (default: 3)
  --prompt <text>      Prompt text; repeat to customise the suite (default: 3 short prompts)
  --max-tokens <n>     max_tokens per request (default: 256)
  --max-usd <usd>      Hard spend cap in USD, checked before every request
                       (default: ${DEFAULT_MAX_USD}; free offers cost 0; unverified receipts
                       are charged at their estimate)
  --no-cap             Run without any spend cap (alias: --no-spend-cap)
  --check-cache        Check prompt caching and its billing: each run sends one long
                       prompt twice (cold, then warm) with a fresh cache_salt and
                       compares the receipts with the offer's advertised prices;
                       cannot be combined with --prompt
  --format <format>    table (default), markdown or json
  --timeout-ms <ms>    Per-request timeout in milliseconds (default: 60000)
  --describe           Print machine-readable JSON describing flags, types, defaults, exit codes and output fields
  -h, --help           Show this help
  --version            Print the version

Offers are fetched from GET /v1/exchange/offers?model=<id>; each request is
streamed (POST /v1/chat/completions with X-CE-Pin-Offer) to measure TTFT and
decode tok/s. The returned receipt (GET /v1/exchange/receipts/{job_id}) is
verified offline against GET /v1/exchange/.well-known/keys.json for usage/cost.

The API key is read only from the MALIBU_API_KEY environment variable and is
never printed or written to the report.

Exit codes: 0 completed (including a clean --max-usd stop), 1 runtime error or
any failed run / unverified receipt / failed cache check, 2 usage error.`;

const FORMATS = new Set(["table", "markdown", "json"]);

const CLI_OPTIONS = {
  "base-url": { type: "string" },
  model: { type: "string" },
  offer: { type: "string" },
  "free-only": { type: "boolean", default: false },
  runs: { type: "string", default: "3" },
  prompt: { type: "string", multiple: true },
  "max-tokens": { type: "string", default: "256" },
  "max-usd": { type: "string" },
  "no-cap": { type: "boolean", default: false },
  "no-spend-cap": { type: "boolean", default: false },
  "check-cache": { type: "boolean", default: false },
  format: { type: "string", default: "table" },
  "timeout-ms": { type: "string", default: "60000" },
  describe: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", default: false },
};

/** Every flag name accepted by parseArgs; tests assert parity with DESCRIBE.options. */
export const CLI_OPTION_NAMES = Object.keys(CLI_OPTIONS);

/** Machine-readable CLI description printed by --describe (no network access, no API key). */
export const DESCRIBE = {
  name: "malibu-bench",
  version: VERSION,
  description:
    "Benchmark live Malibu Exchange offers side by side: TTFT, decode tok/s, latency, usage, cost and offline receipt verification",
  usage: "MALIBU_API_KEY=<key> malibu-bench --model <id> [options]",
  exitCodes: {
    "0": "completed (including a clean --max-usd stop)",
    "1": "runtime error or any failed run / unverified receipt / failed cache check",
    "2": "usage error",
  },
  environment: [
    {
      name: "MALIBU_API_KEY",
      required: true,
      description:
        "Exchange buyer API key; read only from the environment and never printed or written to the report",
    },
  ],
  options: [
    {
      name: "base-url",
      flag: "--base-url",
      type: "string",
      required: false,
      default: DEFAULT_BASE_URL,
      description: "Exchange base URL",
    },
    {
      name: "model",
      flag: "--model",
      type: "string",
      required: true,
      default: null,
      description: "Model id to benchmark",
    },
    {
      name: "offer",
      flag: "--offer",
      type: "string",
      required: false,
      default: null,
      description: "Benchmark only this offer id (pinned with X-CE-Pin-Offer)",
    },
    {
      name: "free-only",
      flag: "--free-only",
      type: "boolean",
      required: false,
      default: false,
      description: "Benchmark only ready offers with is_free=true",
    },
    {
      name: "runs",
      flag: "--runs",
      type: "integer",
      required: false,
      default: 3,
      description: "Requests per offer, or cold and warm pairs with --check-cache",
    },
    {
      name: "prompt",
      flag: "--prompt",
      type: "string",
      multiple: true,
      required: false,
      default: DEFAULT_PROMPTS,
      conflictsWith: ["check-cache"],
      description: "Prompt text; repeat to customise the suite",
    },
    {
      name: "max-tokens",
      flag: "--max-tokens",
      type: "integer",
      required: false,
      default: 256,
      description: "max_tokens per request",
    },
    {
      name: "max-usd",
      flag: "--max-usd",
      type: "string",
      required: false,
      default: DEFAULT_MAX_USD,
      format: "decimal USD",
      conflictsWith: ["no-cap", "no-spend-cap"],
      description:
        "Hard spend cap in USD checked before every request; mutually exclusive with --no-cap",
    },
    {
      name: "no-cap",
      flag: "--no-cap",
      type: "boolean",
      required: false,
      default: false,
      description: "Run without any spend cap",
    },
    {
      name: "no-spend-cap",
      flag: "--no-spend-cap",
      type: "boolean",
      required: false,
      default: false,
      aliasOf: "no-cap",
      description: "Alias for --no-cap",
    },
    {
      name: "check-cache",
      flag: "--check-cache",
      type: "boolean",
      required: false,
      default: false,
      conflictsWith: ["prompt"],
      description:
        "Check prompt caching and its billing: each run sends one long prompt twice (cold, then warm) with a fresh cache_salt and compares the receipts with the offer's advertised prices",
    },
    {
      name: "format",
      flag: "--format",
      type: "string",
      required: false,
      default: "table",
      enum: ["table", "markdown", "json"],
      description: "Report format",
    },
    {
      name: "timeout-ms",
      flag: "--timeout-ms",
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
    {
      name: "version",
      flag: "--version",
      type: "boolean",
      required: false,
      default: false,
      description: "Print the version",
    },
  ],
  output: {
    formats: ["table", "markdown", "json"],
    fields: [
      { name: "baseUrl", type: "string", description: "Exchange base URL" },
      { name: "model", type: "string", description: "Benchmarked model id" },
      { name: "generatedAt", type: "string", description: "ISO-8601 timestamp of the report" },
      { name: "runsPerOffer", type: "integer", description: "Requested runs per offer" },
      { name: "maxTokens", type: "integer", description: "max_tokens sent per request" },
      { name: "prompts", type: "array<string>", description: "Prompt suite used for the runs" },
      {
        name: "maxUsd",
        type: "string|null",
        description: "Applied spend cap in USD, or null when uncapped",
      },
      {
        name: "offers",
        type: "array<object>",
        description:
          "Per-offer results: offerId, displayName, providerSlug, modelId, isFree, ttftMsAvg, decodeTpsAvg, totalMsAvg, outputTokens, costUsd, costNanos, receiptsVerified, runsSent, runsCompleted, runs[], and cache with --check-cache",
      },
      {
        name: "runs",
        type: "array<object>",
        description:
          "Per-run entries: run, prompt, ok, ttftMs, totalMs, decodeTps, promptTokens, completionTokens, costUsd, costNanos, receipt, receiptError, finishReason, error",
      },
      {
        name: "cache",
        type: "object",
        description: `Per-offer entry, only with --check-cache: status (${CACHE_STATUSES.join(", ")}), hitRatio, effectiveInputUsdPerMtok, pairs[] (run, status, detail, cold, warm); cold and warm have promptTokens, cachedTokens, receiptCachedTokens, billing (match, mismatch, not_comparable or null), status, detail, inputCharge (promptTokens, nanos), and warm is null when it was not sent`,
      },
      {
        name: "totalCostNanos",
        type: "string",
        description: "Total verified cost in nanos (integer string)",
      },
      { name: "totalCostUsd", type: "number", description: "Total verified cost in USD" },
      {
        name: "stoppedReason",
        type: "string|null",
        description: "Why the benchmark stopped early, or null",
      },
    ],
    tableColumns: [
      "Offer",
      "TTFT ms",
      "Decode tok/s",
      "Total ms",
      "Out tok",
      "Cost (USD)",
      "Receipts",
    ],
    cacheTableColumns: CACHE_COLUMNS,
  },
};

export function parseCliArgs(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: CLI_OPTIONS,
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    return { help: true, version: false, describe: false };
  }
  if (values.version) {
    return { help: false, version: true, describe: false };
  }
  if (values.describe) {
    return { help: false, version: false, describe: true };
  }

  const model = values.model?.trim();
  if (!model) {
    throw new Error("--model is required");
  }
  const baseUrl = (values["base-url"]?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");

  const runs = Number(values.runs);
  if (!Number.isInteger(runs) || runs < 1) {
    throw new Error(`invalid --runs ${JSON.stringify(values.runs)} (expected a positive integer)`);
  }
  const maxTokens = Number(values["max-tokens"]);
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new Error(
      `invalid --max-tokens ${JSON.stringify(values["max-tokens"])} (expected a positive integer)`,
    );
  }
  const timeoutMs = Number(values["timeout-ms"]);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(
      `invalid --timeout-ms ${JSON.stringify(values["timeout-ms"])} (expected positive milliseconds)`,
    );
  }
  const format = values.format;
  if (!FORMATS.has(format)) {
    throw new Error(`invalid --format ${JSON.stringify(format)} (expected table, markdown or json)`);
  }
  const noCap = values["no-cap"] === true || values["no-spend-cap"] === true;
  if (noCap && values["max-usd"] !== undefined) {
    throw new Error("--max-usd and --no-cap are mutually exclusive");
  }
  let maxUsdNanos = null;
  let capSource = "none";
  if (values["max-usd"] !== undefined) {
    maxUsdNanos = parseUsdToNanos(values["max-usd"]);
    capSource = "flag";
  } else if (!noCap) {
    maxUsdNanos = parseUsdToNanos(DEFAULT_MAX_USD);
    capSource = "default";
  }

  const checkCache = values["check-cache"] === true;
  if (checkCache && values.prompt !== undefined) {
    throw new Error("--check-cache and --prompt are mutually exclusive");
  }
  let prompts = DEFAULT_PROMPTS;
  if (Array.isArray(values.prompt) && values.prompt.length > 0) {
    prompts = values.prompt.map((prompt) => prompt.trim());
    if (prompts.some((prompt) => prompt.length === 0)) {
      throw new Error("--prompt values must not be empty");
    }
  }

  let offer;
  if (values.offer !== undefined) {
    offer = values.offer.trim();
    if (offer.length === 0) {
      throw new Error("--offer must not be empty");
    }
  }

  const exchangeKey = env.MALIBU_API_KEY?.trim();
  if (!exchangeKey) {
    throw new Error("missing API key: set MALIBU_API_KEY");
  }

  return {
    help: false,
    version: false,
    describe: false,
    ctx: {
      baseUrl,
      model,
      offer,
      freeOnly: values["free-only"] === true,
      runs,
      prompts,
      maxTokens,
      checkCache,
      maxUsdNanos,
      capSource,
      format,
      timeoutMs,
      exchangeKey,
    },
  };
}

/** One-line stderr note describing which spend cap is in force. */
export function capNotice(capSource) {
  if (capSource === "default") {
    return `Note: spend capped at $${DEFAULT_MAX_USD} by default; pass --max-usd <usd> to change it, --free-only for $0 offers, or --no-cap to remove it.\n`;
  }
  if (capSource === "none") {
    return "Warning: --no-cap given; this run has no spend cap.\n";
  }
  return "";
}

function collectProblems(report) {
  let failedRuns = 0;
  let unverifiedReceipts = 0;
  let failedCacheChecks = 0;
  for (const offer of report.offers) {
    for (const run of offer.runs) {
      if (!run.ok) {
        failedRuns += 1;
      } else if (run.receipt !== "verified") {
        unverifiedReceipts += 1;
      }
    }
    failedCacheChecks += (offer.cache?.pairs ?? []).filter((pair) => isCacheFailure(pair.status)).length;
  }
  return { failedRuns, unverifiedReceipts, failedCacheChecks };
}

/**
 * CLI entry point. Returns `{ exitCode, stdout, stderr }` without touching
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
  if (parsed.version) {
    return { exitCode: 0, stdout: `${VERSION}\n`, stderr: "" };
  }
  if (parsed.describe) {
    return { exitCode: 0, stdout: `${JSON.stringify(DESCRIBE, null, 2)}\n`, stderr: "" };
  }

  const notice = capNotice(parsed.ctx.capSource);

  try {
    const report = await runBenchmark(parsed.ctx);
    const output = formatReport(report, parsed.ctx.format);
    const { failedRuns, unverifiedReceipts, failedCacheChecks } = collectProblems(report);
    if (failedRuns > 0 || unverifiedReceipts > 0 || failedCacheChecks > 0) {
      const parts = [];
      if (failedRuns > 0) parts.push(`${failedRuns} failed run(s)`);
      if (unverifiedReceipts > 0) parts.push(`${unverifiedReceipts} unverified receipt(s)`);
      if (failedCacheChecks > 0) parts.push(`${failedCacheChecks} failed cache check(s)`);
      return {
        exitCode: 1,
        stdout: output,
        stderr: `${notice}Warning: ${parts.join("; ")}\n`,
      };
    }
    return { exitCode: 0, stdout: output, stderr: notice };
  } catch (error) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `${notice}Error: ${error instanceof Error ? error.message : String(error)}\n`,
    };
  }
}
