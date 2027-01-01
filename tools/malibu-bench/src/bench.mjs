import {
  CACHE_PROMPT,
  CACHE_PROMPT_LABEL,
  checkBilling,
  checkRequest,
  inputCharge,
  judgePair,
  newCacheSalt,
  summarizeCache,
} from "./cache.mjs";
import { SseParser } from "./sse.mjs";
import { VerifyError, verifyReceiptBundle } from "./verify.mjs";

export const DEFAULT_BASE_URL = "https://exchange.malibu.tech";

export const DEFAULT_PROMPTS = [
  "Reply with the single word: ready.",
  "What is 17 + 25? Answer with only the number.",
  "Name the capital of France in one word.",
];

export function joinUrl(baseUrl, path) {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

/** Parse a decimal USD amount into integer nanos (1 USD = 1e9 nanos). */
export function parseUsdToNanos(text) {
  if (typeof text !== "string") {
    throw new Error("invalid --max-usd value (expected a decimal USD amount)");
  }
  const trimmed = text.trim();
  if (!/^\d+(\.\d{1,9})?$/.test(trimmed)) {
    throw new Error(
      `invalid --max-usd ${JSON.stringify(text)} (expected a non-negative USD amount with up to 9 decimals)`,
    );
  }
  const [whole, frac = ""] = trimmed.split(".");
  return BigInt(whole) * 1_000_000_000n + BigInt((frac + "000000000").slice(0, 9));
}

export function nanosToUsd(nanos) {
  const value = typeof nanos === "bigint" ? nanos : BigInt(nanos);
  const whole = value / 1_000_000_000n;
  const frac = value % 1_000_000_000n;
  return Number(whole) + Number(frac) / 1e9;
}

export function formatUsdNanos(nanos) {
  const value = typeof nanos === "bigint" ? nanos : BigInt(nanos);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / 1_000_000_000n;
  const frac = (abs % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}$${whole.toString()}${frac.length > 0 ? `.${frac}` : ".00"}`;
}

function apiErrorSuffix(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object") {
      const error = parsed.error;
      if (error !== null && typeof error === "object") {
        const code = typeof error.code === "string" ? error.code : "";
        const message = typeof error.message === "string" ? error.message : "";
        if (message.length > 0) {
          return code.length > 0 ? ` (${code}: ${message})` : ` (${message})`;
        }
      } else if (typeof error === "string" && error.length > 0) {
        return ` (${error})`;
      }
      if (typeof parsed.message === "string" && parsed.message.length > 0) {
        return ` (${parsed.message})`;
      }
    }
  } catch {
    // Non-JSON body; never echo the raw body.
  }
  return "";
}

async function getJson(fetchImpl, url, timeoutMs) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    const pathname = new URL(url).pathname;
    throw new Error(`GET ${pathname} failed with HTTP ${response.status}${apiErrorSuffix(text)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid JSON response from ${new URL(url).pathname}: ${error.message}`);
  }
}

/**
 * Conservative upfront cost bound for one request, in nanos. Returns 0 for
 * free offers. Throws when the offer does not expose the input/output
 * all-in prices needed to enforce --max-usd.
 */
export function estimateRunCostNanos(offer, prompt, maxTokens) {
  const inputPrice = offer.input_all_in_micro_usd_per_mtok;
  const outputPrice = offer.output_all_in_micro_usd_per_mtok;
  if (
    !Number.isInteger(inputPrice) ||
    inputPrice < 0 ||
    !Number.isInteger(outputPrice) ||
    outputPrice < 0
  ) {
    throw new Error(
      `cannot enforce --max-usd: offer ${offer.offer_id} does not expose input_all_in_micro_usd_per_mtok and output_all_in_micro_usd_per_mtok pricing`,
    );
  }
  if (inputPrice === 0 && outputPrice === 0) {
    return 0n;
  }
  // Conservative prompt overestimate (~3 chars/token) plus chat template overhead.
  const promptTokensEstimate = BigInt(Math.ceil(prompt.length / 3) + 64);
  const ceilDiv = (a, b) => (a + b - 1n) / b;
  // price is micro-USD per 1M tokens; 1 token * price / 1000 = nanos.
  const inputNanos = ceilDiv(promptTokensEstimate * BigInt(inputPrice), 1000n);
  const outputNanos = ceilDiv(BigInt(maxTokens) * BigInt(outputPrice), 1000n);
  return inputNanos + outputNanos;
}

export function selectOffers(offers, ctx) {
  if (ctx.offer !== undefined) {
    const found = offers.find((offer) => offer.offer_id === ctx.offer);
    if (found === undefined) {
      throw new Error(`offer ${JSON.stringify(ctx.offer)} not found for model ${ctx.model}`);
    }
    if (ctx.freeOnly && found.is_free !== true) {
      throw new Error(`offer ${JSON.stringify(ctx.offer)} is not a free offer`);
    }
    return [found];
  }
  const ready = (offer) => offer.status_badge === undefined || offer.status_badge === "ready";
  const selected = ctx.freeOnly
    ? offers.filter((offer) => offer.is_free === true && ready(offer))
    : offers.filter(ready);
  if (selected.length === 0) {
    throw new Error(
      ctx.freeOnly
        ? `no free ready offers found for model ${ctx.model}`
        : `no ready offers found for model ${ctx.model}`,
    );
  }
  return selected;
}

function average(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

class HttpError extends Error {
  constructor(request, status, body) {
    super(`${request} failed with HTTP ${status}${apiErrorSuffix(body)}`);
    this.status = status;
    this.body = body;
  }
}

/** A plain error code such as `rate_limited`; anything else from the server is dropped. */
function safeCode(value) {
  return typeof value === "string" && /^[a-z][a-z_]{0,39}$/.test(value) ? value : null;
}

/** Describe a failure without server text, which may quote the salt, the key or the prompt. */
function describeQuietly(failure, timeoutMs, fallback) {
  if (failure instanceof HttpError) {
    let code = null;
    try {
      code = safeCode(JSON.parse(failure.body)?.error?.code);
    } catch {
      // Not JSON, so there is no code.
    }
    return `HTTP ${failure.status}${code === null ? "" : ` (${code})`}`;
  }
  if (failure instanceof VerifyError) return failure.code;
  if (["AbortError", "TimeoutError"].includes(failure?.name)) return `timeout after ${timeoutMs} ms`;
  return fallback;
}

async function runOnce({ ctx, offer, runNumber, prompt, cacheSalt, keysDocument, fetchImpl, now, timeoutMs }) {
  const started = now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let ttftMs = null;
  let lastTokenMs = null;
  let contentChunks = 0;
  let totalMs = null;
  let promptTokens = null;
  let completionTokens = null;
  let costNanos = null;
  let receipt = "missing";
  let receiptError = null;
  let finishReason = null;
  let error = null;
  let ok = false;
  let usage = null;
  let verified = null;
  let receiptProblem = "receipt_missing";

  try {
    const response = await fetchImpl(joinUrl(ctx.baseUrl, "/v1/chat/completions"), {
      method: "POST",
      headers: {
        Accept: "text/event-stream",
        "Content-Type": "application/json",
        Authorization: `Bearer ${ctx.exchangeKey}`,
        "X-CE-Pin-Offer": offer.offer_id,
      },
      body: JSON.stringify({
        model: ctx.model,
        messages: [{ role: "user", content: prompt }],
        stream: true,
        max_tokens: ctx.maxTokens,
        stream_options: { include_usage: true },
        cache_salt: cacheSalt,
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new HttpError("POST /v1/chat/completions", response.status, text);
    }
    const jobId = response.headers?.get?.("x-ce-job-id")?.trim() || null;
    let sawDone = false;

    const processEvent = (event) => {
      if (!event || typeof event.data !== "string") return false;
      const data = event.data.trim();
      if (data === "[DONE]") return true;
      let chunk;
      try {
        chunk = JSON.parse(data);
      } catch {
        return false;
      }
      if (chunk === null || typeof chunk !== "object") return false;
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
      if (choice && typeof choice === "object") {
        const delta = choice.delta;
        if (delta && typeof delta === "object") {
          const hasContent =
            (typeof delta.content === "string" && delta.content.length > 0) ||
            (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) ||
            (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0);
          if (hasContent) {
            contentChunks += 1;
            lastTokenMs = now() - started;
            ttftMs ??= lastTokenMs;
          }
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
          finishReason = choice.finish_reason;
          // Usage usually counts the end-of-sequence token, which arrives as the finish chunk.
          lastTokenMs = now() - started;
        }
      }
      if (chunk.usage && typeof chunk.usage === "object") {
        usage = chunk.usage;
      }
      return false;
    };

    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      try {
        while (!sawDone) {
          const { value, done } = await reader.read();
          if (done) break;
          const text = decoder.decode(value, { stream: true });
          for (const event of parser.push(text)) {
            if (processEvent(event)) {
              sawDone = true;
              break;
            }
          }
        }
        if (!sawDone) {
          const tail = decoder.decode();
          if (tail.length > 0) {
            for (const event of parser.push(tail)) {
              if (processEvent(event)) {
                sawDone = true;
                break;
              }
            }
          }
          if (!sawDone) {
            for (const event of parser.finish()) {
              if (processEvent(event)) {
                sawDone = true;
                break;
              }
            }
          }
        }
      } finally {
        try {
          await reader.cancel();
        } catch {
          // Stream already closed.
        }
        try {
          reader.releaseLock();
        } catch {
          // Reader already released.
        }
      }
    } else {
      const text = await response.text();
      const parser = new SseParser();
      for (const event of parser.push(text)) {
        if (processEvent(event)) {
          sawDone = true;
          break;
        }
      }
      if (!sawDone) {
        for (const event of parser.finish()) {
          processEvent(event);
        }
      }
    }
    totalMs = now() - started;

    // Fetch and verify the detached receipt bundle offline.
    if (jobId !== null) {
      try {
        const receiptResponse = await fetchImpl(
          joinUrl(ctx.baseUrl, `/v1/exchange/receipts/${encodeURIComponent(jobId)}`),
          {
            method: "GET",
            headers: {
              Accept: "application/json",
              Authorization: `Bearer ${ctx.exchangeKey}`,
            },
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        const receiptText = await receiptResponse.text();
        if (!receiptResponse.ok) {
          throw new HttpError(`GET /v1/exchange/receipts/${jobId}`, receiptResponse.status, receiptText);
        }
        receiptProblem = "receipt_invalid";
        let bundle;
        try {
          bundle = JSON.parse(receiptText);
        } catch (parseError) {
          throw new Error(`invalid receipt JSON: ${parseError.message}`);
        }
        const checked = verifyReceiptBundle(keysDocument, bundle, Date.now());
        if (checked.core.job_id !== jobId) {
          throw new VerifyError(
            "job_id_mismatch",
            `receipt core job_id ${checked.core.job_id} does not match ${jobId}`,
          );
        }
        verified = checked;
        receipt = "verified";
        costNanos = BigInt(verified.core.charge.buyer_debit_nanos);
        promptTokens = verified.core.usage.prompt_tokens;
        completionTokens =
          verified.core.usage.visible_output_tokens + verified.core.usage.reasoning_output_tokens;
      } catch (verifyFailure) {
        receipt = "invalid";
        receiptError = cacheSalt
          ? describeQuietly(
              verifyFailure,
              timeoutMs,
              receiptProblem === "receipt_invalid" ? "the receipt is not valid JSON" : "the receipt request failed",
            )
          : verifyFailure instanceof VerifyError
            ? `${verifyFailure.code}: ${verifyFailure.message}`
            : verifyFailure.message;
      }
    } else {
      receipt = "missing";
      receiptError = "response did not include X-CE-Job-Id";
    }
    if (receipt !== "verified" && usage !== null) {
      if (promptTokens === null && Number.isInteger(usage.prompt_tokens)) {
        promptTokens = usage.prompt_tokens;
      }
      if (completionTokens === null && Number.isInteger(usage.completion_tokens)) {
        completionTokens = usage.completion_tokens;
      }
    }
    ok = true;
  } catch (failure) {
    ok = false;
    error = cacheSalt
      ? describeQuietly(failure, timeoutMs, "the request could not be sent or its answer could not be read")
      : failure && failure.name === "AbortError"
        ? `timeout after ${timeoutMs} ms`
        : failure instanceof Error
          ? failure.message
          : String(failure);
  } finally {
    clearTimeout(timer);
  }

  if (totalMs === null) {
    totalMs = now() - started;
  }
  // The first token ends TTFT, so only the tokens after it belong to the decode interval.
  let decodeTps = null;
  if (completionTokens !== null && completionTokens > 1 && contentChunks > 1 && lastTokenMs > ttftMs) {
    decodeTps = (completionTokens - 1) / ((lastTokenMs - ttftMs) / 1000);
  }
  return {
    run: runNumber,
    prompt: cacheSalt ? CACHE_PROMPT_LABEL : prompt,
    ok,
    ttftMs,
    totalMs,
    decodeTps,
    promptTokens,
    completionTokens,
    costNanos,
    receipt,
    receiptError,
    finishReason: cacheSalt ? safeCode(finishReason) : finishReason,
    error,
    usage,
    verified,
    receiptProblem,
  };
}

const OFFER_PRICES = [
  "input_all_in_micro_usd_per_mtok",
  "cache_read_all_in_micro_usd_per_mtok",
  "output_all_in_micro_usd_per_mtok",
];

/** Whether later requests can be estimated with these prices; the cache-read price is optional. */
function hasUsablePrices(offer) {
  const isPrice = (value) => Number.isSafeInteger(value) && value >= 0;
  return (
    isPrice(offer?.input_all_in_micro_usd_per_mtok) &&
    isPrice(offer.output_all_in_micro_usd_per_mtok) &&
    isPrice(offer.cache_read_all_in_micro_usd_per_mtok ?? 0)
  );
}

/**
 * Send the same long prefix twice with one fresh salt and judge the result. `send(requests, salt)` returns
 * null when the spend cap has no room for that many requests; the cold one needs room for both. `offer` in
 * the result carries new prices when they changed during the run.
 */
async function runCachePair({ offer, runNumber, maxTokens, send, fetchOffer }) {
  const cacheSalt = newCacheSalt();
  const coldRun = await send(2, cacheSalt);
  if (coldRun === null) return null;
  const warmRun = coldRun.ok ? await send(1, cacheSalt) : null;
  const describe = (run) => run && { ...checkRequest(offer, run, maxTokens), inputCharge: inputCharge(run) };
  const cold = describe(coldRun);
  const warm = describe(warmRun);

  let currentOffer = offer;
  const disputed = [
    [cold, coldRun],
    [warm, warmRun],
  ].filter(([request]) => request?.status === "billing_mismatch");
  if (disputed.length > 0) {
    const latest = await fetchOffer(offer.offer_id);
    const usable = hasUsablePrices(latest);
    if (usable) currentOffer = { ...offer, ...Object.fromEntries(OFFER_PRICES.map((field) => [field, latest[field]])) };
    for (const [request, run] of disputed) {
      if (!usable) {
        request.detail += " (the offer's current prices were not available to rule out a price change)";
      } else if (checkBilling(latest, run.verified, run.usage, maxTokens).billing !== "mismatch") {
        request.billing = "not_comparable";
        request.status = "billing_not_comparable";
        request.detail = `the offer's prices changed during the run (${request.detail})`;
      }
    }
  }
  const pair = { run: runNumber, ...judgePair(cold, warm), cold, warm };
  return { pair, offer: currentOffer };
}

function buildOfferReport(offer, runs, cachePairs) {
  const okRuns = runs.filter((run) => run.ok);
  const ttfts = okRuns.map((run) => run.ttftMs).filter((value) => typeof value === "number");
  const tps = okRuns.map((run) => run.decodeTps).filter((value) => typeof value === "number");
  const totals = okRuns.map((run) => run.totalMs).filter((value) => typeof value === "number");
  const outTokens = okRuns
    .map((run) => run.completionTokens)
    .filter((value) => typeof value === "number");
  const verifiedCosts = okRuns
    .map((run) => run.costNanos)
    .filter((value) => value !== null);
  const costNanos = verifiedCosts.reduce((sum, value) => sum + value, 0n);
  return {
    offerId: offer.offer_id,
    displayName: offer.display_name ?? null,
    providerSlug: offer.provider_slug ?? null,
    modelId: offer.model_id ?? null,
    isFree: offer.is_free === true,
    ttftMsAvg: average(ttfts),
    decodeTpsAvg: average(tps),
    totalMsAvg: average(totals),
    outputTokens: outTokens.length > 0 ? outTokens.reduce((sum, value) => sum + value, 0) : null,
    costUsd: nanosToUsd(costNanos),
    costNanos: costNanos.toString(),
    receiptsVerified: okRuns.filter((run) => run.receipt === "verified").length,
    runsSent: runs.length,
    runsCompleted: okRuns.length,
    ...(cachePairs && { cache: summarizeCache(cachePairs) }),
    runs: runs.map((run) => ({
      run: run.run,
      prompt: run.prompt,
      ok: run.ok,
      ttftMs: run.ttftMs,
      totalMs: run.totalMs,
      decodeTps: run.decodeTps,
      promptTokens: run.promptTokens,
      completionTokens: run.completionTokens,
      costUsd: run.costNanos === null ? null : nanosToUsd(run.costNanos),
      costNanos: run.costNanos === null ? null : run.costNanos.toString(),
      receipt: run.receipt,
      receiptError: run.receiptError,
      finishReason: run.finishReason,
      error: run.error,
    })),
  };
}

/**
 * Run the benchmark described by ctx. No output is written here; returns the
 * plain JSON-serialisable report.
 */
export async function runBenchmark(ctx, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is not available; Node.js 20+ is required");
  }
  const now = options.now ?? (() => performance.now());
  const timeoutMs = ctx.timeoutMs ?? 60000;

  const fetchOffers = () =>
    getJson(
      fetchImpl,
      joinUrl(ctx.baseUrl, `/v1/exchange/offers?model=${encodeURIComponent(ctx.model)}`),
      timeoutMs,
    );
  const offers = await fetchOffers();
  if (!Array.isArray(offers)) {
    throw new Error("unexpected /v1/exchange/offers response: expected a JSON array");
  }
  const targets = selectOffers(offers, ctx);
  const keysDocument = await getJson(
    fetchImpl,
    joinUrl(ctx.baseUrl, "/v1/exchange/.well-known/keys.json"),
    timeoutMs,
  );
  if (
    keysDocument === null ||
    typeof keysDocument !== "object" ||
    !Array.isArray(keysDocument.keys)
  ) {
    throw new Error("unexpected keys response: expected a keys array");
  }

  const fetchOffer = async (offerId) => {
    try {
      return (await fetchOffers()).find((candidate) => candidate.offer_id === offerId);
    } catch {
      return undefined;
    }
  };

  const prompts = ctx.checkCache ? [CACHE_PROMPT] : ctx.prompts;
  const estimate = (offer, prompt) => {
    const input = offer.input_all_in_micro_usd_per_mtok;
    const cacheRead = offer.cache_read_all_in_micro_usd_per_mtok;
    // A cache read can cost more than ordinary input. An unusable input price must still be refused.
    const dearer = ctx.checkCache && Number.isInteger(input) && input >= 0 && cacheRead > input;
    return estimateRunCostNanos(
      dearer ? { ...offer, input_all_in_micro_usd_per_mtok: cacheRead } : offer,
      prompt,
      ctx.maxTokens,
    );
  };
  const capNanos = ctx.maxUsdNanos ?? null;
  if (capNanos !== null) {
    // Fail before sending any request if pricing cannot bound the spend.
    for (const offer of targets) {
      estimate(offer, prompts[0] ?? "");
    }
  }

  let spentNanos = 0n;
  let totalCostNanos = 0n;
  let stoppedReason = null;
  const offersReport = [];

  for (const target of targets) {
    let offer = target;
    const runs = [];
    const cachePairs = ctx.checkCache ? [] : null;
    let capReached = false;

    /** Send one request, or return null when `requests` more of them could exceed the cap. */
    const send = async (runIndex, requests, cacheSalt) => {
      const prompt = prompts[(runIndex - 1) % prompts.length];
      let estimateNanos = null;
      if (capNanos !== null) {
        estimateNanos = estimate(offer, prompt);
        const needed = estimateNanos * BigInt(requests);
        if (spentNanos + needed > capNanos) {
          stoppedReason = `max-usd cap reached: spent ${formatUsdNanos(spentNanos)} + next estimate ${formatUsdNanos(needed)} > cap ${formatUsdNanos(capNanos)}`;
          capReached = true;
          return null;
        }
      }
      const runResult = await runOnce({
        ctx,
        offer,
        runNumber: runIndex,
        prompt,
        cacheSalt,
        keysDocument,
        fetchImpl,
        now,
        timeoutMs,
      });
      runs.push(runResult);
      if (runResult.costNanos !== null) {
        spentNanos += runResult.costNanos;
        totalCostNanos += runResult.costNanos;
      } else if (capNanos !== null && estimateNanos !== null) {
        // Unverified receipts are accounted at their upfront estimate so the cap stays hard.
        spentNanos += estimateNanos;
      }
      return runResult;
    };

    for (let runIndex = 1; runIndex <= ctx.runs && !capReached; runIndex += 1) {
      if (!ctx.checkCache) {
        await send(runIndex, 1);
        continue;
      }
      const result = await runCachePair({
        offer,
        runNumber: runIndex,
        maxTokens: ctx.maxTokens,
        send: (requests, cacheSalt) => send(runIndex, requests, cacheSalt),
        fetchOffer,
      });
      if (result !== null) {
        cachePairs.push(result.pair);
        offer = result.offer;
      }
    }
    if (runs.length > 0) {
      offersReport.push(buildOfferReport(offer, runs, cachePairs));
    }
    if (capReached) {
      // Skip the blocked offer but keep trying later offers (for example free ones).
      continue;
    }
  }

  return {
    baseUrl: ctx.baseUrl,
    model: ctx.model,
    generatedAt: new Date().toISOString(),
    runsPerOffer: ctx.runs,
    maxTokens: ctx.maxTokens,
    prompts: ctx.checkCache ? [CACHE_PROMPT_LABEL] : ctx.prompts,
    maxUsd: capNanos === null ? null : formatUsdNanos(capNanos).replace("$", ""),
    offers: offersReport,
    totalCostNanos: totalCostNanos.toString(),
    totalCostUsd: nanosToUsd(totalCostNanos),
    stoppedReason,
  };
}
