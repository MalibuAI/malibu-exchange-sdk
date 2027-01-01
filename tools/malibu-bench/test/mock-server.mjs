import crypto from "node:crypto";
import http from "node:http";

import { canonicalizeJCS } from "../src/verify.mjs";

export const TEST_MODEL = "test-model";
export const TEST_API_KEY = "test-secret-key-do-not-print";

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const publicDer = publicKey.export({ format: "der", type: "spki" });
const publicB64 = publicDer.subarray(publicDer.length - 32).toString("base64url");

export const OFFERS = [
  {
    offer_id: "offer-cheap",
    provider_slug: "acme-gpu",
    display_name: "Acme GPU",
    trust_tier: "verified",
    status_badge: "ready",
    model_id: TEST_MODEL,
    valid_until_ms: 4102444800000,
    is_free: false,
    input_all_in_micro_usd_per_mtok: 40000,
    output_all_in_micro_usd_per_mtok: 160000,
  },
  {
    offer_id: "offer-free",
    provider_slug: "promo-gpu",
    display_name: "Promo GPU",
    trust_tier: "verified",
    status_badge: "ready",
    model_id: TEST_MODEL,
    valid_until_ms: 4102444800000,
    is_free: true,
    input_all_in_micro_usd_per_mtok: 0,
    output_all_in_micro_usd_per_mtok: 0,
  },
  {
    offer_id: "offer-restricted",
    provider_slug: "slow-gpu",
    display_name: "Slow GPU",
    trust_tier: "restricted",
    status_badge: "restricted",
    model_id: TEST_MODEL,
    valid_until_ms: 4102444800000,
    is_free: false,
    input_all_in_micro_usd_per_mtok: 10000,
    output_all_in_micro_usd_per_mtok: 10000,
  },
];

function signEnvelope(schema, payload) {
  const raw = Buffer.from(canonicalizeJCS(payload), "utf8");
  const message = Buffer.concat([Buffer.from(`${schema}\n`, "utf8"), raw]);
  const signature = crypto.sign(null, message, privateKey);
  return {
    schema,
    kid: "ex-k1",
    raw_jcs_b64: raw.toString("base64url"),
    sig_b64: signature.toString("base64url"),
  };
}

/** Bid prices behind CACHE_OFFER; awkward on purpose so every rounding step shows. */
const CACHE_BID = { input: 40333n, cacheRead: 2017n, output: 160007n, feeBps: 500n };
export const CACHE_OFFER = {
  ...OFFERS[0],
  offer_id: "offer-cache",
  input_all_in_micro_usd_per_mtok: 42350,
  cache_read_all_in_micro_usd_per_mtok: 2118,
  output_all_in_micro_usd_per_mtok: 168007,
};
export const FREE_CACHE_OFFER = { ...OFFERS[1], cache_read_all_in_micro_usd_per_mtok: 0 };

/** Bills like the exchange: from the bid, each part rounded down and the fee rounded up. */
export function cacheReceiptPayloads({ jobId, offerId, promptTokens, cachedTokens, outputTokens, bid = CACHE_BID }) {
  const free = offerId === FREE_CACHE_OFFER.offer_id;
  const supplier = (tokens, price) => (free ? 0n : (BigInt(tokens) * price) / 1000n);
  const uncached = promptTokens - cachedTokens;
  const input = supplier(uncached, bid.input);
  const cacheRead = supplier(cachedTokens, bid.cacheRead);
  const output = supplier(outputTokens, bid.output);
  const raw = input + cacheRead + output;
  const fee = (raw * bid.feeBps + 9999n) / 10000n;
  const display = (nanos) => (nanos * (10000n + bid.feeBps)) / 10000n;
  const shown = display(input) + display(cacheRead) + display(output);
  const noWrites = { cache_write_short_tokens: 0, cache_write_long_tokens: 0 };
  return {
    core: {
      job_id: jobId,
      offer_id: offerId,
      model_id: TEST_MODEL,
      charge_source: free ? "promo_zero" : "usage_reported_clamped",
      charge: {
        funding_source: free ? "PROMO_ZERO" : "BUYER_HOLD",
        raw_supplier_nanos: Number(raw),
        buyer_debit_nanos: Number(raw + fee),
        cap_held_nanos: 0,
      },
      split: {
        input_nanos: Number(input),
        cache_read_nanos: Number(cacheRead),
        cache_write_short_nanos: 0,
        cache_write_long_nanos: 0,
        output_nanos: Number(output),
        fixed_fee_nanos: 0,
      },
      usage: {
        prompt_tokens: promptTokens,
        uncached_input_tokens: uncached,
        cache_read_tokens: cachedTokens,
        ...noWrites,
        visible_output_tokens: outputTokens,
        reasoning_output_tokens: 0,
        clamped_uncached_input_tokens: uncached,
        clamped_cache_read_tokens: cachedTokens,
        clamped_cache_write_short_tokens: 0,
        clamped_cache_write_long_tokens: 0,
        clamped_visible_output_tokens: outputTokens,
        clamped_reasoning_output_tokens: 0,
      },
    },
    buyerPrice: {
      input_display_nanos: Number(display(input)),
      cache_read_display_nanos: Number(display(cacheRead)),
      cache_write_short_display_nanos: 0,
      cache_write_long_display_nanos: 0,
      output_display_nanos: Number(display(output)),
      fixed_fee_display_nanos: 0,
      cap_reduction_nanos: 0,
      fee_rounding_nanos: Number(raw + fee - shown),
      total_nanos: Number(raw + fee),
    },
  };
}

function buildReceiptBundle(jobId, offerId) {
  const totalNanos = offerId === "offer-free" ? 0 : 237300;
  const inputNanos = offerId === "offer-free" ? 0 : 109200;
  const outputNanos = offerId === "offer-free" ? 0 : totalNanos - inputNanos;

  const corePayload = {
    job_id: jobId,
    offer_id: offerId,
    model_id: TEST_MODEL,
    charge: {
      raw_supplier_nanos: totalNanos,
      buyer_debit_nanos: totalNanos,
    },
    split: {
      input_nanos: inputNanos,
      cache_read_nanos: 0,
      cache_write_short_nanos: 0,
      cache_write_long_nanos: 0,
      output_nanos: outputNanos,
      fixed_fee_nanos: 0,
    },
    usage: {
      prompt_tokens: 12,
      visible_output_tokens: 4,
      reasoning_output_tokens: 0,
    },
  };
  return signBundle(corePayload, {
    input_display_nanos: inputNanos,
    cache_read_display_nanos: 0,
    cache_write_short_display_nanos: 0,
    cache_write_long_display_nanos: 0,
    output_display_nanos: outputNanos,
    fixed_fee_display_nanos: 0,
    cap_reduction_nanos: 0,
    fee_rounding_nanos: 0,
    total_nanos: totalNanos,
  });
}

function signBundle(corePayload, buyerPrice) {
  const coreEnv = signEnvelope("ce-receipt-core/v1", corePayload);
  const coreRaw = Buffer.from(coreEnv.raw_jcs_b64, "base64url");
  const coreSha = crypto.createHash("sha256").update(coreRaw).digest("hex");

  const buyerEnv = signEnvelope("ce-receipt-buyer/v1", {
    core_sha256: coreSha,
    buyer_account_id: "buyer-1",
    buyer_limit_nanos: 5000000,
    authorized_nanos: 5000000,
    buyer_price: buyerPrice,
  });
  const providerEnv = signEnvelope("ce-receipt-provider/v1", {
    core_sha256: coreSha,
    notice_epoch: 0,
    notice_seq: 0,
    settlement_mode: "push",
    upstream_fee_bps_included: 0,
  });
  return { core_env: coreEnv, buyer_env: buyerEnv, provider_env: providerEnv };
}

function writeJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

/**
 * options.cache turns on a salted prompt cache. It may define `usage(phase, usage)` to change the
 * streamed usage, `receipt(phase, payloads)` to change what gets signed, and `respond(phase, res, body)`
 * to answer a chat request itself (return true when it did).
 */
export async function startMockExchange(options = {}) {
  const offers = options.offers ?? OFFERS;
  const seenSalts = new Set();
  const requests = [];
  const jobs = new Map();
  let jobCounter = 0;
  let tamperReceipt = false;
  const chunkDelayMs = options.chunkDelayMs ?? 15;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url, "http://127.0.0.1");
      requests.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
        headers: req.headers,
        body,
      });

      if (url.pathname === "/v1/exchange/offers" && req.method === "GET") {
        if (url.searchParams.get("model") !== TEST_MODEL) {
          writeJson(res, 400, { error: { code: "unknown_model", message: "unknown model" } });
          return;
        }
        writeJson(res, 200, typeof offers === "function" ? offers() : offers);
        return;
      }
      if (url.pathname === "/v1/exchange/.well-known/keys.json" && req.method === "GET") {
        writeJson(res, 200, {
          keys: [
            {
              kid: "ex-k1",
              purpose: "receipt",
              pubkey_b64: publicB64,
              status: "active",
              not_before_ms: 0,
              not_after_ms: null,
              revoked_at_ms: null,
              compromised_at_ms: null,
            },
          ],
        });
        return;
      }
      if (url.pathname === "/v1/chat/completions" && req.method === "POST") {
        if (req.headers.authorization !== `Bearer ${TEST_API_KEY}`) {
          writeJson(res, 401, { error: { code: "unauthorized", message: "invalid API key" } });
          return;
        }
        const pinOffer = req.headers["x-ce-pin-offer"];
        if (typeof pinOffer !== "string" || pinOffer.length === 0) {
          writeJson(res, 400, { error: { code: "missing_pin", message: "missing X-CE-Pin-Offer" } });
          return;
        }
        jobCounter += 1;
        const jobId = `00000000-0000-4000-8000-${String(jobCounter).padStart(12, "0")}`;
        let usage = { prompt_tokens: 12, completion_tokens: 4 };
        let payloads = null;
        let phase = null;
        if (options.cache) {
          const request = JSON.parse(body);
          phase = seenSalts.has(request.cache_salt) ? "warm" : "cold";
          seenSalts.add(request.cache_salt);
          if (options.cache.respond?.(phase, res, request)) return;
          const promptTokens = 2000;
          const cachedTokens = phase === "warm" ? 1920 : 0;
          payloads = cacheReceiptPayloads({
            jobId,
            offerId: pinOffer,
            promptTokens,
            cachedTokens,
            outputTokens: 4,
          });
          usage = {
            prompt_tokens: promptTokens,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: cachedTokens },
          };
          options.cache.receipt?.(phase, payloads);
          usage = options.cache.usage?.(phase, usage) ?? usage;
        }
        jobs.set(jobId, { offerId: pinOffer, payloads });
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          "X-CE-Job-Id": jobId,
        });
        const write = (data) => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(`data: ${JSON.stringify(data)}\n\n`);
          }
        };
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        write({ id: "c1", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        await wait(chunkDelayMs);
        write({ id: "c1", choices: [{ index: 0, delta: { content: "rea" }, finish_reason: null }] });
        await wait(chunkDelayMs);
        write({ id: "c1", choices: [{ index: 0, delta: { content: "dy" }, finish_reason: null }] });
        await wait(chunkDelayMs);
        write({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        write({
          id: "c1",
          choices: [],
          usage,
        });
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      const receiptMatch = url.pathname.match(/^\/v1\/exchange\/receipts\/([^/]+)$/);
      if (receiptMatch && req.method === "GET") {
        if (req.headers.authorization !== `Bearer ${TEST_API_KEY}`) {
          writeJson(res, 401, { error: { code: "unauthorized", message: "invalid API key" } });
          return;
        }
        const jobId = decodeURIComponent(receiptMatch[1]);
        const job = jobs.get(jobId);
        if (job === undefined || job.payloads?.withheld) {
          writeJson(res, 404, { error: { code: "not_found", message: "job not found" } });
          return;
        }
        if (options.cache?.rawReceipt) {
          res.end(options.cache.rawReceipt);
          return;
        }
        const bundle = job.payloads
          ? signBundle(job.payloads.core, job.payloads.buyerPrice)
          : buildReceiptBundle(jobId, job.offerId);
        if (tamperReceipt) {
          const sig = bundle.core_env.sig_b64;
          bundle.core_env.sig_b64 = (sig.startsWith("A") ? "B" : "A") + sig.slice(1);
        }
        writeJson(res, 200, bundle);
        return;
      }
      writeJson(res, 404, { error: { code: "not_found", message: `unknown route ${url.pathname}` } });
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    setTamperReceipt(value) {
      tamperReceipt = value;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
