import crypto from "node:crypto";

/** About 1,600 words, so more than 1,024 tokens with any tokenizer. */
export const CACHE_PROMPT = `${Array(20)
  .fill(
    "Prompt caching lets a provider keep the work it did for the start of a long request and reuse it " +
      "when the next request begins with the same text. The reused part is billed at a lower rate, so the " +
      "response and the signed receipt must agree on how many tokens were read from the cache. This passage " +
      "is repeated to make the shared beginning long enough to be stored, and it carries no other meaning. " +
      "Please read it once and then follow the short instruction at the end.",
  )
  .join("\n")}\nReply with the single word: ready.`;

/** Shown in reports instead of the long prefix. */
export const CACHE_PROMPT_LABEL = "(built-in cache-check prefix)";

/** Pair results, most serious first. A report shows the most serious one per offer. */
export const CACHE_STATUSES = [
  "billing_mismatch",
  "request_failed",
  "receipt_invalid",
  "receipt_missing",
  "usage_invalid",
  "usage_missing",
  "billing_not_comparable",
  "warm_not_sent",
  "cold_already_cached",
  "warm_not_cached",
  "ok",
];

/** Results that leave the billing correct or unchecked by choice; every other one fails the run. */
const PASSING = new Set(["warm_not_sent", "cold_already_cached", "warm_not_cached", "ok"]);

export function isCacheFailure(status) {
  return !PASSING.has(status);
}

export function newCacheSalt() {
  return crypto.randomBytes(32).toString("base64url");
}

const CHARGED_COUNTS = [
  "prompt_tokens",
  "cache_read_tokens",
  "clamped_uncached_input_tokens",
  "clamped_cache_read_tokens",
  "clamped_cache_write_short_tokens",
  "clamped_cache_write_long_tokens",
  "visible_output_tokens",
  "reasoning_output_tokens",
  "clamped_visible_output_tokens",
  "clamped_reasoning_output_tokens",
];

const isUint = (value) => Number.isSafeInteger(value) && value >= 0;

/**
 * Range of honest charges for `tokens` at an advertised all-in price, in thousandths of a nano.
 *
 * The exchange charges from the bid price before its fee (golden vector `vector3_rounding`): each part is
 * rounded down, then the fee is rounded up. An offer shows only the price with the fee, as a whole number,
 * so the exact price may be up to 1 micro-USD per 1M tokens away. A price of 0 is exact.
 */
function chargeRange(tokens, price) {
  const count = BigInt(tokens);
  return price === 0
    ? { low: 0n, high: 0n }
    : { low: count * BigInt(price - 1), high: count * BigInt(price + 1) };
}

/**
 * Compare a verified receipt with the offer's advertised prices and with the `usage` the response reported.
 * Counts the response left out are not compared. Every part that has a price is compared, so an overcharge is
 * found even when another part is not comparable. Details never quote text from the server.
 *
 * Returns `{ billing: "match" | "mismatch" | "not_comparable", detail }`.
 */
export function checkBilling(offer, { core, buyer }, reported, maxTokens) {
  const notComparable = (detail) => ({ billing: "not_comparable", detail });
  const mismatch = (detail) => ({ billing: "mismatch", detail });
  const { usage, charge } = core;
  const price = buyer.buyer_price;

  if (core.offer_id !== offer.offer_id) {
    return notComparable("the receipt is for another offer");
  }
  const absent = CHARGED_COUNTS.find((name) => !isUint(usage[name]));
  if (absent !== undefined) {
    return notComparable(`the receipt has no usage.${absent}`);
  }
  if (
    !["BUYER_HOLD", "PROMO_ZERO"].includes(charge.funding_source) ||
    !["usage_reported_clamped", "provider_signed_receipt", "promo_zero"].includes(core.charge_source)
  ) {
    return notComparable("the receipt is not for an ordinary completed charge");
  }

  const reportedCached = reported?.prompt_tokens_details?.cached_tokens;
  if (isUint(reportedCached) && reportedCached !== usage.cache_read_tokens) {
    return mismatch(
      `the response reported ${reportedCached} cached tokens but the receipt says ${usage.cache_read_tokens}`,
    );
  }
  const uncached = usage.clamped_uncached_input_tokens;
  const cached = usage.clamped_cache_read_tokens;
  const cacheWrites = usage.clamped_cache_write_short_tokens + usage.clamped_cache_write_long_tokens;
  const chargedInput = uncached + cached + cacheWrites;
  if (chargedInput > usage.prompt_tokens) {
    return mismatch(`${chargedInput} input tokens were charged but the receipt counts only ${usage.prompt_tokens}`);
  }
  if (isUint(reported?.prompt_tokens) && chargedInput > reported.prompt_tokens) {
    return mismatch(`${chargedInput} input tokens were charged but the response reported only ${reported.prompt_tokens}`);
  }
  if (cached > usage.cache_read_tokens) {
    return mismatch(`${cached} tokens were charged as cached but only ${usage.cache_read_tokens} were cached`);
  }
  const fullRate = usage.prompt_tokens - usage.cache_read_tokens;
  if (uncached > fullRate) {
    return mismatch(`${uncached} tokens were charged at the full input rate but only ${fullRate} were not cached`);
  }
  const visible = usage.clamped_visible_output_tokens;
  const reasoning = usage.clamped_reasoning_output_tokens;
  if (visible > usage.visible_output_tokens || reasoning > usage.reasoning_output_tokens) {
    return mismatch(
      `${visible + reasoning} output tokens were charged but the receipt counts only ${usage.visible_output_tokens + usage.reasoning_output_tokens}`,
    );
  }
  // Reasoning may honestly come on top of max_tokens (golden vector `additive_reasoning_clamped`).
  if (visible > maxTokens) {
    return mismatch(`${visible} visible output tokens were charged but max_tokens was ${maxTokens}`);
  }
  if (isUint(reported?.completion_tokens)) {
    // Providers differ on whether completion_tokens includes reasoning, so allow both.
    const reportedReasoning = reported.completion_tokens_details?.reasoning_tokens;
    const mostOutput = reported.completion_tokens + (isUint(reportedReasoning) ? reportedReasoning : reasoning);
    if (visible + reasoning > mostOutput) {
      return mismatch(
        `${visible + reasoning} output tokens were charged but the response reported at most ${mostOutput}`,
      );
    }
  }

  const reduced = charge.cap_held_nanos > 0 || price.cap_reduction_nanos > 0;
  let notCompared = null;
  if (cacheWrites > 0 || price.fixed_fee_display_nanos > 0) {
    notCompared = "the receipt charges a cache-write or fixed fee that the offer does not advertise";
  } else if (reduced) {
    notCompared = "the charge was reduced to stay within the buyer's limit";
  }

  const parts = [
    ["input", uncached, offer.input_all_in_micro_usd_per_mtok, price.input_display_nanos],
    ["cached input", cached, offer.cache_read_all_in_micro_usd_per_mtok, price.cache_read_display_nanos],
    [
      "output",
      visible + reasoning,
      offer.output_all_in_micro_usd_per_mtok,
      price.output_display_nanos,
    ],
  ];
  let low = 0n;
  let high = 0n;
  let usedParts = 0n;
  for (const [name, tokens, advertised, charged] of parts) {
    if (tokens > 0 && !isUint(advertised)) {
      notCompared ??= `the offer does not advertise a price for ${name}`;
      continue;
    }
    const range = chargeRange(tokens, tokens > 0 ? advertised : 0);
    // Rounded down before the fee (at most 100%) and again after it: less than 3 nanos together.
    const tooLow = !reduced && BigInt(charged) * 1000n < range.low - 3000n;
    if (BigInt(charged) * 1000n > range.high || tooLow) {
      return mismatch(
        `${name}: ${tokens} tokens were charged ${charged} nanos but the advertised price gives about ${(range.low + range.high) / 2000n}`,
      );
    }
    low += range.low;
    high += range.high;
    if (tokens > 0) usedParts += 1n;
  }
  if (notCompared !== null) return notComparable(notCompared);
  const debit = BigInt(charge.buyer_debit_nanos) * 1000n;
  const feeRounding = high > 0n ? 1000n : 0n;
  if (debit > high + feeRounding || debit < low - 2000n * usedParts) {
    return mismatch(
      `total: ${charge.buyer_debit_nanos} nanos were charged but the advertised prices give about ${(low + high) / 2000n}`,
    );
  }
  return { billing: "match", detail: "" };
}

/** Judge one request of a pair. `status` is null when the request raised no problem. */
export function checkRequest(offer, run, maxTokens) {
  const reported = run.usage?.prompt_tokens_details?.cached_tokens ?? undefined;
  const promptTokens = run.usage?.prompt_tokens;
  const receiptCached = run.verified?.core.usage.cache_read_tokens;
  const facts = {
    promptTokens: isUint(promptTokens) ? promptTokens : null,
    cachedTokens: isUint(reported) ? reported : null,
    receiptCachedTokens: isUint(receiptCached) ? receiptCached : null,
    billing: null,
    status: null,
    detail: "",
  };
  if (!run.ok) {
    return { ...facts, status: "request_failed", detail: run.error };
  }
  if (run.verified === null) {
    return { ...facts, status: run.receiptProblem, detail: run.receiptError };
  }
  const { billing, detail } = checkBilling(offer, run.verified, run.usage, maxTokens);
  facts.billing = billing;
  if (billing === "mismatch") {
    return { ...facts, status: "billing_mismatch", detail };
  }
  if (reported === undefined) {
    return {
      ...facts,
      status: "usage_missing",
      detail: "the response did not report usage.prompt_tokens_details.cached_tokens",
    };
  }
  if (facts.cachedTokens === null || facts.promptTokens === null || facts.cachedTokens > facts.promptTokens) {
    return {
      ...facts,
      status: "usage_invalid",
      detail: `the response reported ${facts.cachedTokens ?? "an invalid number of"} cached of ${facts.promptTokens ?? "an invalid number of"} prompt tokens`,
    };
  }
  if (billing === "not_comparable") {
    return { ...facts, status: "billing_not_comparable", detail };
  }
  return facts;
}

/** Combine the two requests of a pair; `warm` is null when it was not sent. */
export function judgePair(cold, warm) {
  const problems = [
    ["cold", cold],
    ["warm", warm],
  ]
    .filter(([, request]) => request?.status)
    .map(([phase, request]) => ({ status: request.status, detail: `${phase}: ${request.detail}` }));
  if (problems.length > 0) {
    return problems.sort((a, b) => CACHE_STATUSES.indexOf(a.status) - CACHE_STATUSES.indexOf(b.status))[0];
  }
  if (warm === null) {
    return { status: "warm_not_sent", detail: "the spend cap was reached after the cold request" };
  }
  if (cold.cachedTokens > 0) {
    return {
      status: "cold_already_cached",
      detail: `cold: ${cold.cachedTokens} tokens were already cached; a fresh cache_salt should start with an empty cache`,
    };
  }
  if (warm.cachedTokens === 0) {
    return { status: "warm_not_cached", detail: "warm: no tokens were read from the cache" };
  }
  return { status: "ok", detail: "" };
}

/** Per-offer summary. Ratios and prices come from the warm requests. */
export function summarizeCache(pairs) {
  let prompt = 0;
  let cached = 0;
  let receiptPrompt = 0;
  let receiptNanos = 0;
  for (const { warm } of pairs) {
    if (warm === null) continue;
    if (warm.promptTokens !== null && warm.cachedTokens !== null && warm.cachedTokens <= warm.promptTokens) {
      prompt += warm.promptTokens;
      cached += warm.cachedTokens;
    }
    if (warm.inputCharge !== null && warm.billing !== "not_comparable") {
      receiptPrompt += warm.inputCharge.promptTokens;
      receiptNanos += warm.inputCharge.nanos;
    }
  }
  const status = CACHE_STATUSES.find((candidate) => pairs.some((pair) => pair.status === candidate));
  return {
    status,
    hitRatio: prompt > 0 ? cached / prompt : null,
    // nanos per token equals USD per 1M tokens divided by 1000.
    effectiveInputUsdPerMtok: receiptPrompt > 0 ? receiptNanos / receiptPrompt / 1000 : null,
    pairs,
  };
}

/** What the verified receipt charged for the whole prompt, cached and not. */
export function inputCharge(run) {
  if (run.verified === null) return null;
  const { core, buyer } = run.verified;
  return {
    promptTokens: core.usage.prompt_tokens,
    nanos: buyer.buyer_price.input_display_nanos + buyer.buyer_price.cache_read_display_nanos,
  };
}
