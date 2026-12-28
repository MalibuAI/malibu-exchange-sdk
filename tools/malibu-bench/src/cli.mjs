import { parseArgs } from "node:util";

import { DEFAULT_BASE_URL, DEFAULT_PROMPTS, parseUsdToNanos, runBenchmark } from "./bench.mjs";
import { formatReport } from "./format.mjs";

export const VERSION = "0.1.0";

export const USAGE = `malibu-bench - benchmark live Malibu Exchange offers side by side

Usage:
  MALIBU_API_KEY=<key> malibu-bench --model <id> [options]

Options:
  --base-url <url>     Exchange base URL (default: ${DEFAULT_BASE_URL})
  --model <id>         Model id to benchmark (required)
  --offer <id>         Benchmark only this offer id (pinned with X-CE-Pin-Offer)
  --free-only          Benchmark only ready offers with is_free=true
  --runs <n>           Requests per offer (default: 3)
  --prompt <text>      Prompt text; repeat to customise the suite (default: 3 short prompts)
  --max-tokens <n>     max_tokens per request (default: 256)
  --max-usd <usd>      Hard spend cap in USD, checked before every request
                       (free offers cost 0; unverified receipts are charged at their estimate)
  --format <format>    table (default), markdown or json
  --timeout-ms <ms>    Per-request timeout in milliseconds (default: 60000)
  -h, --help           Show this help
  --version            Print the version

Offers are fetched from GET /v1/exchange/offers?model=<id>; each request is
streamed (POST /v1/chat/completions with X-CE-Pin-Offer) to measure TTFT and
decode tok/s. The returned receipt (GET /v1/exchange/receipts/{job_id}) is
verified offline against GET /v1/exchange/.well-known/keys.json for usage/cost.

The API key is read only from the MALIBU_API_KEY environment variable and is
never printed or written to the report.

Exit codes: 0 completed (including a clean --max-usd stop), 1 runtime error or
any failed run / unverified receipt, 2 usage error.`;

const FORMATS = new Set(["table", "markdown", "json"]);

export function parseCliArgs(argv, env = process.env) {
  const { values } = parseArgs({
    args: argv,
    options: {
      "base-url": { type: "string" },
      model: { type: "string" },
      offer: { type: "string" },
      "free-only": { type: "boolean", default: false },
      runs: { type: "string", default: "3" },
      prompt: { type: "string", multiple: true },
      "max-tokens": { type: "string", default: "256" },
      "max-usd": { type: "string" },
      format: { type: "string", default: "table" },
      "timeout-ms": { type: "string", default: "60000" },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", default: false },
    },
    allowPositionals: false,
    strict: true,
  });

  if (values.help) {
    return { help: true, version: false };
  }
  if (values.version) {
    return { help: false, version: true };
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
  let maxUsdNanos = null;
  if (values["max-usd"] !== undefined) {
    maxUsdNanos = parseUsdToNanos(values["max-usd"]);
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
    ctx: {
      baseUrl,
      model,
      offer,
      freeOnly: values["free-only"] === true,
      runs,
      prompts,
      maxTokens,
      maxUsdNanos,
      format,
      timeoutMs,
      exchangeKey,
    },
  };
}

function collectProblems(report) {
  let failedRuns = 0;
  let unverifiedReceipts = 0;
  for (const offer of report.offers) {
    for (const run of offer.runs) {
      if (!run.ok) {
        failedRuns += 1;
      } else if (run.receipt !== "verified") {
        unverifiedReceipts += 1;
      }
    }
  }
  return { failedRuns, unverifiedReceipts };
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

  try {
    const report = await runBenchmark(parsed.ctx);
    const output = formatReport(report, parsed.ctx.format);
    const { failedRuns, unverifiedReceipts } = collectProblems(report);
    if (failedRuns > 0 || unverifiedReceipts > 0) {
      const parts = [];
      if (failedRuns > 0) parts.push(`${failedRuns} failed run(s)`);
      if (unverifiedReceipts > 0) parts.push(`${unverifiedReceipts} unverified receipt(s)`);
      return {
        exitCode: 1,
        stdout: output,
        stderr: `Warning: ${parts.join("; ")}\n`,
      };
    }
    return { exitCode: 0, stdout: output, stderr: "" };
  } catch (error) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    };
  }
}
