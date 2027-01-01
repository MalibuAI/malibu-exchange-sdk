import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import { CACHE_PROMPT, checkBilling } from "../src/cache.mjs";
import { DESCRIBE, main, parseCliArgs } from "../src/cli.mjs";
import {
  CACHE_OFFER,
  FREE_CACHE_OFFER,
  TEST_API_KEY,
  TEST_MODEL,
  cacheReceiptPayloads,
  startMockExchange,
} from "./mock-server.mjs";

const ENV = { MALIBU_API_KEY: TEST_API_KEY };

async function run(t, mockOptions = {}, args = []) {
  const mock = await startMockExchange({
    offers: [CACHE_OFFER],
    chunkDelayMs: 0,
    ...mockOptions,
    cache: mockOptions.cache ?? {},
  });
  t.after(() => mock.close());
  const result = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--check-cache", "--runs", "1", "--format", "json", ...args],
    ENV,
  );
  const chats = mock.requests
    .filter((request) => request.path === "/v1/chat/completions")
    .map((request) => JSON.parse(request.body));
  const output = result.stdout + result.stderr;
  for (const { cache_salt: salt } of chats) {
    assert.ok(!output.includes(salt), "raw cache_salt leaked");
  }
  assert.ok(!output.includes(TEST_API_KEY), "API key leaked");
  const report = args.includes("table") || args.includes("markdown") ? null : JSON.parse(result.stdout);
  return { result, chats, report, cache: report?.offers[0]?.cache, mock };
}

/** Rewrites one priced part so the receipt stays internally consistent and correctly signed. */
function recharge({ core, buyerPrice }, part, displayNanos) {
  const delta = displayNanos - buyerPrice[`${part}_display_nanos`];
  buyerPrice[`${part}_display_nanos`] += delta;
  buyerPrice.total_nanos += delta;
  core.charge.buyer_debit_nanos += delta;
}

/** Signs correctly priced charges for other token counts. */
function rebill(payloads, counts) {
  Object.assign(
    payloads,
    cacheReceiptPayloads({
      jobId: payloads.core.job_id,
      offerId: CACHE_OFFER.offer_id,
      promptTokens: 2000,
      cachedTokens: 1920,
      outputTokens: 4,
      ...counts,
    }),
  );
}

const warmOnly = (change) => ({ receipt: (phase, payloads) => phase === "warm" && change(payloads) });

test("a correctly billed cold and warm pair passes", async (t) => {
  const { result, chats, report, cache } = await run(t);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(chats.length, 2);
  assert.deepEqual(chats[0], chats[1]);
  assert.equal(Buffer.from(chats[0].cache_salt, "base64url").length, 32);
  assert.ok(chats[0].messages[0].content.split(/\s+/).length > 1024, "prefix must exceed 1,024 tokens");

  assert.equal(cache.status, "ok");
  assert.equal(cache.hitRatio, 0.96);
  // The receipt charges 3387 nanos for 80 tokens and 4065 for 1920 cached ones: 7452 / 2000 / 1000.
  assert.ok(Math.abs(cache.effectiveInputUsdPerMtok - 0.003726) < 1e-12, String(cache.effectiveInputUsdPerMtok));
  assert.equal(cache.pairs[0].cold.cachedTokens, 0);
  assert.equal(cache.pairs[0].warm.cachedTokens, 1920);
  assert.equal(cache.pairs[0].warm.receiptCachedTokens, 1920);
  assert.equal(cache.pairs[0].warm.billing, "match");
  assert.ok(!result.stdout.includes(CACHE_PROMPT.slice(0, 60)), "the long prefix is not echoed");
  assert.equal(report.offers[0].runsSent, 2);
});

test("every run uses a fresh salt", async (t) => {
  const { result, chats } = await run(t, {}, ["--runs", "3"]);
  assert.equal(result.exitCode, 0, result.stderr);
  assert.equal(chats.length, 6);
  assert.equal(new Set(chats.map((chat) => chat.cache_salt)).size, 3);
});

test("free offers pass when nothing is charged and fail when something is", async (t) => {
  const free = await run(t, { offers: [FREE_CACHE_OFFER] });
  assert.equal(free.result.exitCode, 0, free.result.stderr);
  assert.equal(free.cache.status, "ok");
  assert.equal(free.cache.effectiveInputUsdPerMtok, 0);

  const charged = await run(t, {
    offers: [FREE_CACHE_OFFER],
    cache: { receipt: (phase, payloads) => phase === "cold" && recharge(payloads, "input", 1) },
  });
  assert.equal(charged.cache.status, "billing_mismatch");
});

const mismatches = {
  "cached tokens billed at the input rate": [
    (payloads) => recharge(payloads, "cache_read", 81312),
    /cached input.*charged 81312/,
  ],
  "cached tokens also billed as ordinary input": [
    ({ core }) => {
      core.usage.clamped_uncached_input_tokens = core.usage.prompt_tokens;
      core.usage.uncached_input_tokens = core.usage.prompt_tokens;
    },
    /3920 input tokens.*receipt counts only 2000/,
  ],
  "cached tokens moved to ordinary input": [
    ({ core }) => {
      core.usage.clamped_uncached_input_tokens = 2000;
      core.usage.clamped_cache_read_tokens = 0;
    },
    /2000 tokens were charged at the full input rate.*80/,
  ],
  "cached tokens also listed as uncached": [
    ({ core }) => {
      core.usage.uncached_input_tokens = 2000;
      core.usage.clamped_uncached_input_tokens = 2000;
      core.usage.clamped_cache_read_tokens = 0;
    },
    /2000 tokens were charged at the full input rate.*80/,
  ],
  "a larger prompt than the response reported": [
    (payloads) => rebill(payloads, { promptTokens: 3920, cachedTokens: 1920 }),
    /3920 input tokens were charged but the response reported only 2000/,
  ],
  "more output than the receipt counts": [
    (payloads) => {
      rebill(payloads, { outputTokens: 4000 });
      payloads.core.usage.visible_output_tokens = 4;
    },
    /4000 output tokens were charged but the receipt counts only 4/,
  ],
  "more output than the response reported": [
    (payloads) => rebill(payloads, { outputTokens: 200 }),
    /200 output tokens were charged but the response reported at most 4/,
  ],
  "receipt and response disagree on cached tokens": [
    ({ core }) => {
      core.usage.cache_read_tokens = 1000;
      core.usage.uncached_input_tokens = 1000;
    },
    /response reported 1920 cached tokens.*receipt says 1000/,
  ],
  "output overcharged": [(payloads) => recharge(payloads, "output", 900), /output.*charged 900/],
  "undercharged cached tokens": [(payloads) => recharge(payloads, "cache_read", 100), /cached input.*charged 100/],
  "an extra amount hidden in fee rounding": [
    ({ core, buyerPrice }) => {
      buyerPrice.fee_rounding_nanos += 50;
      buyerPrice.total_nanos += 50;
      core.charge.buyer_debit_nanos += 50;
    },
    /total.*charged/,
  ],
};
for (const [name, [change, detail]] of Object.entries(mismatches)) {
  test(`billing mismatch: ${name}`, async (t) => {
    const { result, cache } = await run(t, { cache: warmOnly(change) });
    assert.equal(result.exitCode, 1);
    assert.equal(cache.status, "billing_mismatch");
    assert.match(cache.pairs[0].detail, detail);
    assert.match(result.stderr, /1 failed cache check\(s\)/);
  });
}

test("a cold request is checked too", async (t) => {
  const { result, cache } = await run(t, {
    cache: { receipt: (phase, payloads) => phase === "cold" && recharge(payloads, "input", 99999) },
  });
  assert.equal(result.exitCode, 1);
  assert.equal(cache.status, "billing_mismatch");
  assert.match(cache.pairs[0].detail, /^cold: /);
});

test("a mismatch is reported before a less serious problem in the same run", async (t) => {
  const { cache } = await run(t, {
    cache: {
      receipt: (phase, payloads) => {
        if (phase === "cold") recharge(payloads, "input", 99999);
        else payloads.withheld = true;
      },
    },
  });
  assert.equal(cache.status, "billing_mismatch");
  assert.equal(cache.pairs[0].warm.status, "receipt_missing");
});

test("honest receipts are never called a mismatch, whatever the prices, fee and counts", () => {
  let seed = 1;
  const upTo = (limit) => {
    seed = (seed * 48271) % 2147483647;
    return seed % (limit + 1);
  };
  for (let i = 0; i < 5000; i += 1) {
    const [priceLimit, tokenLimit] = [[3000, 5], [60000, 20000], [3000000, 200000]][i % 3];
    const bid = {
      input: BigInt(upTo(priceLimit)),
      cacheRead: BigInt(upTo(priceLimit)),
      output: BigInt(upTo(priceLimit)),
      feeBps: BigInt([0, 1, 500, 999, 2000][upTo(4)]),
    };
    const cachedTokens = upTo(tokenLimit);
    const { core, buyerPrice } = cacheReceiptPayloads({
      jobId: "job", offerId: "offer-cache", promptTokens: cachedTokens + upTo(tokenLimit), cachedTokens, outputTokens: upTo(tokenLimit), bid,
    });
    for (const round of [Math.floor, Math.ceil, Math.round]) {
      const allIn = (price) => round((Number(price) * (10000 + Number(bid.feeBps))) / 10000);
      const offer = {
        offer_id: "offer-cache",
        input_all_in_micro_usd_per_mtok: allIn(bid.input),
        cache_read_all_in_micro_usd_per_mtok: allIn(bid.cacheRead),
        output_all_in_micro_usd_per_mtok: allIn(bid.output),
      };
      const verdict = checkBilling(offer, { core, buyer: { buyer_price: buyerPrice } }, null);
      assert.equal(verdict.billing, "match", `receipt ${i} ${round.name}: ${verdict.detail}`);
    }
  }
});

const withoutCached = (usage) => ({ ...usage, prompt_tokens_details: undefined });
const outcomes = [
  ["cold already cached", "cold_already_cached", 0, {
    cache: {
      usage: (phase, usage) => ({ ...usage, prompt_tokens_details: { cached_tokens: 1920 } }),
      receipt: (phase, payloads) => rebill(payloads, {}),
    },
  }],
  ["warm not cached", "warm_not_cached", 0, {
    cache: {
      usage: (phase, usage) => ({ ...usage, prompt_tokens_details: { cached_tokens: 0 } }),
      receipt: (phase, payloads) => rebill(payloads, { cachedTokens: 0 }),
    },
  }],
  ["cached_tokens left out of the response", "usage_missing", 1, { cache: { usage: (phase, usage) => withoutCached(usage) } }],
  ["cached_tokens that is not a number", "usage_invalid", 1, {
    cache: {
      receipt: (phase, payloads) => phase === "warm" && rebill(payloads, { promptTokens: 100, cachedTokens: 100 }),
      usage: (phase, usage) => phase === "warm" && ({ ...usage, prompt_tokens: 100, prompt_tokens_details: { cached_tokens: "x" } }),
    },
  }],
  ["receipt not available", "receipt_missing", 1, { cache: warmOnly((payloads) => { payloads.withheld = true; }) }],
  ["request refused", "request_failed", 1, {
    cache: {
      respond: (phase, res, body) => {
        if (phase !== "warm") return false;
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "bad", message: `unexpected cache_salt ${body.cache_salt}` } }));
        return true;
      },
    },
  }],
  ["fixed fee the offer does not advertise", "billing_not_comparable", 1, {
    cache: warmOnly((payloads) => {
      recharge(payloads, "fixed_fee", 100);
      payloads.core.split.fixed_fee_nanos = 100;
      payloads.core.charge.raw_supplier_nanos += 100;
    }),
  }],
  ["waived charge", "billing_not_comparable", 1, {
    cache: warmOnly(({ core }) => { core.charge.funding_source = "WAIVED"; core.charge_source = "waived_exchange_restart"; }),
  }],
  ["charge held at the buyer's limit", "billing_not_comparable", 1, {
    cache: warmOnly(({ core }) => { core.charge.cap_held_nanos = 5; }),
  }],
  ["receipt for another offer", "billing_not_comparable", 1, {
    cache: warmOnly(({ core }) => { core.offer_id = "offer-other"; }),
  }],
  ["offer without a cache price", "billing_not_comparable", 1, {
    offers: [{ ...CACHE_OFFER, cache_read_all_in_micro_usd_per_mtok: undefined }],
  }],
  ["receipt without charged token counts", "billing_not_comparable", 1, {
    cache: warmOnly(({ core }) => { delete core.usage.clamped_cache_read_tokens; }),
  }],
];
for (const [name, status, exitCode, options] of outcomes) {
  test(`separate result: ${name} is ${status}`, async (t) => {
    const { result, cache } = await run(t, options);
    assert.equal(cache.status, status, JSON.stringify(cache.pairs));
    assert.equal(result.exitCode, exitCode, result.stderr);
    assert.ok(cache.pairs[0].detail.length > 0);
  });
}

test("a tampered receipt is receipt_invalid", async (t) => {
  const mock = await startMockExchange({ offers: [CACHE_OFFER], cache: {}, chunkDelayMs: 0 });
  t.after(() => mock.close());
  mock.setTamperReceipt(true);
  const result = await main(
    ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--check-cache", "--runs", "1", "--format", "json"],
    ENV,
  );
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.stdout).offers[0].cache.status, "receipt_invalid");
});

test("a price change during the run is not called overbilling", async (t) => {
  let calls = 0;
  const old = { ...CACHE_OFFER, input_all_in_micro_usd_per_mtok: 30000 };
  const { result, cache } = await run(t, { offers: () => [(calls += 1) === 1 ? old : CACHE_OFFER] }, ["--runs", "2"]);
  assert.equal(cache.pairs[0].status, "billing_not_comparable");
  assert.match(cache.pairs[0].detail, /prices changed/);
  assert.equal(cache.pairs[1].status, "ok", "later runs use the new prices");
  assert.equal(result.exitCode, 1);
});

test("a price change is not called overbilling when the receipt is not fully comparable either", async (t) => {
  const { cache_read_all_in_micro_usd_per_mtok: _, ...noCachePrice } = CACHE_OFFER;
  const capped = warmOnly(({ core }) => { core.charge.cap_held_nanos = 5; });
  for (const [offer, cache] of [[CACHE_OFFER, capped], [noCachePrice, {}]]) {
    let calls = 0;
    const old = { ...offer, input_all_in_micro_usd_per_mtok: 30000 };
    const outcome = await run(t, { offers: () => [(calls += 1) === 1 ? old : offer], cache });
    assert.equal(outcome.cache.pairs[0].warm.status, "billing_not_comparable");
    assert.match(outcome.cache.pairs[0].warm.detail, /prices changed/);
  }
});

test("refetching takes over the prices but not the names", async (t) => {
  let calls = 0;
  const old = { ...CACHE_OFFER, input_all_in_micro_usd_per_mtok: 30000 };
  const { report } = await run(t, { offers: () => [(calls += 1) === 1 ? old : { ...CACHE_OFFER, display_name: "forged" }] });
  assert.equal(report.offers[0].displayName, CACHE_OFFER.display_name);
});

test("a count mismatch is still reported when prices changed", async (t) => {
  let calls = 0;
  const { cache } = await run(t, {
    offers: () => [{ ...CACHE_OFFER, output_all_in_micro_usd_per_mtok: 168006 + (calls += 1) }],
    cache: warmOnly(mismatches["receipt and response disagree on cached tokens"][0]),
  });
  assert.equal(cache.status, "billing_mismatch");
});

test("overbilling stays a mismatch when only an unrelated price changed", async (t) => {
  let calls = 0;
  const { cache } = await run(t, {
    offers: () => [{ ...CACHE_OFFER, output_all_in_micro_usd_per_mtok: 168006 + (calls += 1) }],
    cache: warmOnly(mismatches["cached tokens billed at the input rate"][0]),
  });
  assert.equal(cache.status, "billing_mismatch");
});

test("unusable refetched prices keep the report and say so", async (t) => {
  for (const change of [
    { output_all_in_micro_usd_per_mtok: null },
    { cache_read_all_in_micro_usd_per_mtok: "99999" },
    { offer_id: "offer-gone" },
  ]) {
    let calls = 0;
    const { report, cache } = await run(
      t,
      {
        offers: () => [(calls += 1) === 1 ? CACHE_OFFER : { ...CACHE_OFFER, ...change }],
        cache: warmOnly(mismatches["cached tokens billed at the input rate"][0]),
      },
      ["--runs", "2"],
    );
    assert.equal(report.offers[0].runsSent, 4);
    assert.match(cache.pairs[0].detail, /current prices were not available/);
  }
});

test("server text never reaches the cache report", async (t) => {
  const forged = "x\n| forged | row |\u001b[2K";
  const quoting = {
    respond: (phase, res, body) => {
      const salt = body.cache_salt;
      res.writeHead(400, { "Content-Type": "application/json" });
      const message = `salt_${salt.slice(0, 30)} ${salt.slice(5, 35)}_truncated ${TEST_API_KEY} ${body.messages[0].content}`;
      res.end(JSON.stringify({ error: { code: phase === "cold" ? "bad_request" : salt, message } }));
      return true;
    },
  };
  const refused = await run(t, { cache: quoting });
  assert.equal(refused.cache.pairs[0].detail, "cold: HTTP 400 (bad_request)");
  for (const size of [30, 20, 12]) {
    assert.ok(!refused.result.stdout.includes(refused.chats[0].cache_salt.slice(5, 5 + size)));
  }

  const saltAsCode = await run(t, {
    cache: {
      respond: (phase, res, body) => {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: `a_${body.cache_salt.slice(0, 20)}`, message: "no" } }));
        return true;
      },
    },
  });
  assert.equal(saltAsCode.cache.pairs[0].detail, "cold: HTTP 400");

  for (const change of [
    ({ core }) => { core.offer_id = forged; },
    ({ core }) => { core.charge.funding_source = forged; },
    ({ core }) => { core.charge_source = forged; },
    ({ core }) => { core.job_id = forged; },
    ({ core }) => { core.usage.cache_read_tokens = forged; },
  ]) {
    for (const format of ["table", "markdown", "json"]) {
      const { result } = await run(t, { cache: warmOnly(change) }, ["--format", format]);
      assert.ok(!result.stdout.includes("forged"), `${format}: ${result.stdout}`);
      assert.equal(result.exitCode, 1);
    }
  }
});

test("a receipt reply that is not JSON is receipt_invalid and not quoted", async (t) => {
  const { cache } = await run(t, { cache: { rawReceipt: "<html>forged" } });
  assert.equal(cache.status, "receipt_invalid");
  assert.equal(cache.pairs[0].detail, "cold: the receipt is not valid JSON");
});

test("usage that is not a number does not lose the report", async (t) => {
  const hostile = { valueOf: 1, toString: 1 };
  const { cache, chats } = await run(t, {
    cache: { usage: (phase, usage) => ({ ...usage, completion_tokens: hostile, completion_tokens_details: { reasoning_tokens: hostile } }) },
  });
  assert.equal(chats.length, 2);
  assert.equal(cache.status, "ok");
});

test("visible output may not exceed max_tokens, even when the response agrees", async (t) => {
  const { cache } = await run(
    t,
    {
      cache: {
        receipt: (phase, payloads) => phase === "warm" && rebill(payloads, { outputTokens: 20000 }),
        usage: (phase, usage) => phase === "warm" && { ...usage, completion_tokens: 20000 },
      },
    },
    ["--max-tokens", "16"],
  );
  assert.equal(cache.status, "billing_mismatch");
  assert.match(cache.pairs[0].detail, /20000 visible output tokens were charged but max_tokens was 16/);
});

test("more cached tokens charged than read is a mismatch when cache reads cost more", () => {
  const { core, buyerPrice } = cacheReceiptPayloads({
    jobId: "job", offerId: "offer-cache", promptTokens: 2000, cachedTokens: 2000, outputTokens: 4,
  });
  core.usage.cache_read_tokens = 0;
  const reported = { prompt_tokens: 2000, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 0 } };
  const verdict = checkBilling(CACHE_OFFER, { core, buyer: { buyer_price: buyerPrice } }, reported, 16);
  assert.equal(verdict.billing, "mismatch");
  assert.match(verdict.detail, /2000 tokens were charged as cached but only 0/);
});

test("an offer without a cache price is only incomparable when something was cached", async (t) => {
  const offers = [{ ...CACHE_OFFER, cache_read_all_in_micro_usd_per_mtok: undefined }];
  const nothingCached = {
    usage: (phase, usage) => ({ ...usage, prompt_tokens_details: { cached_tokens: 0 } }),
    receipt: (phase, payloads) => rebill(payloads, { cachedTokens: 0 }),
  };
  assert.equal((await run(t, { offers, cache: nothingCached })).cache.status, "warm_not_cached");

  const overcharged = await run(t, { offers, cache: warmOnly((payloads) => recharge(payloads, "output", 70000)) });
  assert.equal(overcharged.cache.status, "billing_mismatch");
});

test("an overcharge is found beside a fixed fee or a reduced charge", async (t) => {
  const fee = (payloads) => {
    recharge(payloads, "fixed_fee", 100);
    payloads.core.split.fixed_fee_nanos = 100;
    payloads.core.charge.raw_supplier_nanos += 100;
  };
  const capped = ({ core }) => { core.charge.cap_held_nanos = 5; };
  for (const change of [fee, capped]) {
    const { cache } = await run(t, { cache: warmOnly((payloads) => { change(payloads); recharge(payloads, "output", 70000); }) });
    assert.equal(cache.status, "billing_mismatch");
  }
  const reduced = await run(t, { cache: warmOnly((payloads) => { capped(payloads); recharge(payloads, "output", 100); }) });
  assert.equal(reduced.cache.status, "billing_not_comparable");
});

test("warm_not_sent: the cold request used up the cap although it was billed correctly", async (t) => {
  const { chats, cache, result } = await run(
    t,
    {
      cache: {
        receipt: (phase, payloads) => rebill(payloads, { promptTokens: 6000, cachedTokens: 0 }),
        usage: (phase, usage) => ({ ...usage, prompt_tokens: 6000 }),
      },
    },
    ["--max-usd", "0.0004"],
  );
  assert.equal(chats.length, 1);
  assert.equal(cache.status, "warm_not_sent");
  assert.equal(result.exitCode, 0, result.stderr);
});

test("an unusable input price is refused before anything is sent", async (t) => {
  for (const price of [null, -1, "42350", undefined]) {
    const mock = await startMockExchange({ offers: [{ ...CACHE_OFFER, input_all_in_micro_usd_per_mtok: price }], cache: {} });
    t.after(() => mock.close());
    const result = await main(["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--check-cache"], ENV);
    assert.match(result.stderr, /cannot enforce --max-usd/);
    assert.ok(!mock.requests.some(({ path }) => path === "/v1/chat/completions"));
  }
});

test("impossible or waived usage is left out of the ratio and price", async (t) => {
  const impossible = await run(t, {
    cache: {
      receipt: (phase, payloads) => phase === "warm" && rebill(payloads, { promptTokens: 1920 }),
      usage: (phase, usage) => phase === "warm" && { prompt_tokens_details: usage.prompt_tokens_details, prompt_tokens: 100 },
    },
  });
  assert.equal(impossible.cache.hitRatio, null);
  const waived = await run(t, { cache: warmOnly(({ core }) => { core.charge.funding_source = "WAIVED"; }) });
  assert.equal(waived.cache.effectiveInputUsdPerMtok, null);
});

test("--max-usd reserves a cache-read price that is higher than the input price", async (t) => {
  const offer = {
    ...CACHE_OFFER,
    input_all_in_micro_usd_per_mtok: 0,
    cache_read_all_in_micro_usd_per_mtok: 5250,
    output_all_in_micro_usd_per_mtok: 0,
  };
  const { chats } = await run(t, { offers: [offer] }, ["--max-usd", "0"]);
  assert.equal(chats.length, 0);
});

test("--max-usd covers the whole pair before the cold request is sent", async (t) => {
  // One request is estimated at about $0.00018 with 256 output tokens.
  const blocked = await run(t, {}, ["--max-usd", "0.0002"]);
  assert.equal(blocked.chats.length, 0);
  assert.deepEqual(blocked.report.offers, []);
  assert.match(blocked.report.stoppedReason, /max-usd cap reached/);
  assert.equal(blocked.result.exitCode, 0);

  const allowed = await run(t, {}, ["--max-usd", "0.0005"]);
  assert.equal(allowed.chats.length, 2);
});

test("--max-usd stops the warm request when the cold one was overcharged", async (t) => {
  const { chats, cache, report } = await run(
    t,
    { cache: { receipt: (phase, payloads) => recharge(payloads, "input", 900000) } },
    ["--max-usd", "0.0005"],
  );
  assert.equal(chats.length, 1);
  assert.equal(cache.status, "billing_mismatch");
  assert.match(report.stoppedReason, /max-usd cap reached/);
});

test("table and markdown show the hit ratio, effective price and result", async (t) => {
  for (const format of ["table", "markdown"]) {
    const good = await run(t, {}, ["--format", format]);
    assert.equal(good.result.exitCode, 0, good.result.stderr);
    for (const column of DESCRIBE.output.cacheTableColumns) {
      assert.ok(good.result.stdout.includes(column), `${format} is missing ${column}`);
    }
    assert.match(good.result.stdout, /offer-cache +\| 0\/2000 +\| 1920\/2000 +\| 96\.0% +\| \$0\.003726 +\| ok/);

    const bad = await run(
      t,
      { cache: warmOnly(mismatches["cached tokens billed at the input rate"][0]) },
      ["--format", format],
    );
    assert.match(bad.result.stdout, /offer-cache run 1: billing_mismatch - warm: cached input/);
  }
});

test("reports without --check-cache are unchanged", async (t) => {
  const mock = await startMockExchange({ chunkDelayMs: 0 });
  t.after(() => mock.close());
  const args = ["--base-url", mock.baseUrl, "--model", TEST_MODEL, "--runs", "1"];
  const json = JSON.parse((await main([...args, "--format", "json"], ENV)).stdout);
  assert.ok(json.offers.every((offer) => !Object.hasOwn(offer, "cache")));
  assert.doesNotMatch((await main(args, ENV)).stdout, /cache/i);
  for (const request of mock.requests.filter(({ path }) => path === "/v1/chat/completions")) {
    assert.ok(!Object.hasOwn(JSON.parse(request.body), "cache_salt"));
  }
});

test("--check-cache rejects --prompt and is described", () => {
  assert.throws(
    () => parseCliArgs(["--model", TEST_MODEL, "--check-cache", "--prompt", "hi"], ENV),
    /--check-cache and --prompt are mutually exclusive/,
  );
  const option = (wanted) => DESCRIBE.options.find(({ name }) => name === wanted);
  assert.deepEqual(option("check-cache").conflictsWith, ["prompt"]);
  assert.deepEqual(option("prompt").conflictsWith, ["check-cache"]);
});

test("a receipt that counts more input than it charges is not a mismatch", async (t) => {
  const { cache } = await run(t, { cache: warmOnly(({ core }) => { core.usage.prompt_tokens = 2100; }) });
  assert.equal(cache.status, "ok", cache.pairs[0].detail);
});

test("golden receipts match whichever way the advertised price was rounded", () => {
  const vectors = JSON.parse(fs.readFileSync(new URL("../../../vectors/receipt-v1.json", import.meta.url), "utf8"));
  const payload = (envelope) => JSON.parse(Buffer.from(envelope.raw_jcs_b64, "base64url").toString("utf8"));
  const bids = {
    vector1_settled: [40000, 2000, 160000],
    vector3_rounding: [40333, 2017, 160007],
    inclusive_reasoning_clamped: [40000, 2000, 160000],
    additive_reasoning_clamped: [40000, 2000, 160000],
  };
  for (const [name, bid] of Object.entries(bids)) {
    const receipt = vectors.receipts.find((entry) => entry.name === name);
    const core = payload(receipt.core_env);
    const buyer = payload(receipt.buyer_env);
    for (const round of [Math.floor, Math.ceil, Math.round]) {
      const [input, cacheRead, output] = bid.map((price) => round((price * 105) / 100));
      const offer = {
        offer_id: core.offer_id,
        input_all_in_micro_usd_per_mtok: input,
        cache_read_all_in_micro_usd_per_mtok: cacheRead,
        output_all_in_micro_usd_per_mtok: output,
      };
      const verdict = checkBilling(offer, { core, buyer }, null, core.effective_max_tokens);
      assert.equal(verdict.billing, "match", `${name} ${round.name}: ${verdict.detail}`);
      const dearer = { ...offer, input_all_in_micro_usd_per_mtok: input - 100 };
      assert.equal(checkBilling(dearer, { core, buyer }, null).billing, "mismatch");
    }
  }
});
