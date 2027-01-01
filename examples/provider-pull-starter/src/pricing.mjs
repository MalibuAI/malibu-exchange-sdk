import crypto from "node:crypto";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { writeFileAtomic } from "./atomic-file.mjs";
import { BID_SCHEMA, parseManifest, signBid, verifySignedBid } from "./bid.mjs";
import { dailyCapReason } from "./daily-cap.mjs";
import { isPlainObject, isSafeUint } from "./jcs.mjs";
import { loadSigningKey, publicKeyB64FromPrivateKey } from "./keys.mjs";
import { isWithinHours } from "./schedule.mjs";

const REQUEST_TIMEOUT_MS = 10000;

/** fetch with a deadline that covers the headers and the body, on top of any caller signal. */
export function fetchWithTimeout(timeoutMs) {
  return (url, init) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    // Older Node 20 and 22 releases can garbage-collect a timeout signal that only
    // AbortSignal.any() refers to, and then it never fires. A listener keeps it alive.
    deadline.addEventListener("abort", () => {});
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    return fetch(url, { ...init, signal });
  };
}

/** Create the per-process pricing loop state (session nonce + revisions). */
export function createPricingState() {
  return {
    sessionNonce: crypto.randomBytes(16).toString("hex"),
    revisionByOffer: new Map(),
  };
}

/** Undercut an integer price by undercutBps (0..10000) using exact integer math. */
export function undercutPrice(price, undercutBps) {
  if (!isSafeUint(price)) {
    throw new Error("price must be a non-negative safe integer");
  }
  if (!isSafeUint(undercutBps) || undercutBps > 10000) {
    throw new Error("undercutBps must be an integer in [0, 10000]");
  }
  return Number((BigInt(price) * BigInt(10000 - undercutBps)) / 10000n);
}

function minNonNegativeInteger(values) {
  let found = null;
  for (const value of values) {
    if (isSafeUint(value) && (found === null || value < found)) {
      found = value;
    }
  }
  return found;
}

/**
 * Compute all-in quote prices for one offer.
 *
 * Rule per component (input, cache_read, output):
 *   candidate = undercut(cheapest competitor price) if any competitor exposes it,
 *               otherwise the cost floor;
 *   if a standing-demand ceiling exists, candidate = min(candidate, ceiling);
 *   quote = max(floor, candidate);
 *
 * Quotes can therefore never drop below the configured cost floors
 * (min_input, min_cache_read, min_output). cache_write_short and
 * cache_write_long mirror the input quote (and are >= min_input).
 */
export function computeQuote({ floors, competitors, demandCeiling = null, undercutBps }) {
  const compInput = minNonNegativeInteger(
    competitors.map((offer) => offer.input_all_in_micro_usd_per_mtok),
  );
  const compCacheRead = minNonNegativeInteger(
    competitors.map((offer) => offer.cache_read_all_in_micro_usd_per_mtok),
  );
  const compOutput = minNonNegativeInteger(
    competitors.map((offer) => offer.output_all_in_micro_usd_per_mtok),
  );
  const ceiling = isSafeUint(demandCeiling) ? demandCeiling : null;

  const quoteComponent = (floor, competitorMin) => {
    let candidate = competitorMin === null ? floor : undercutPrice(competitorMin, undercutBps);
    if (ceiling !== null) {
      candidate = Math.min(candidate, ceiling);
    }
    return Math.max(floor, candidate);
  };

  const input = quoteComponent(floors.min_input, compInput);
  const cacheRead = quoteComponent(floors.min_cache_read, compCacheRead);
  const output = quoteComponent(floors.min_output, compOutput);

  const notes = [];
  if (ceiling !== null && (input > ceiling || cacheRead > ceiling || output > ceiling)) {
    notes.push(
      `cost floor prevents meeting demand ceiling ${ceiling} (input=${input}, cache_read=${cacheRead}, output=${output})`,
    );
  }

  return {
    input_micro_usd_per_mtok: input,
    cache_read_micro_usd_per_mtok: cacheRead,
    cache_write_short_micro_usd_per_mtok: input,
    cache_write_long_micro_usd_per_mtok: input,
    output_micro_usd_per_mtok: output,
    notes,
  };
}

function errorSuffix(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object") {
      const error = parsed.error;
      if (error !== null && typeof error === "object") {
        const code = typeof error.code === "string" ? error.code : "";
        const message = typeof error.message === "string" ? error.message : "";
        if (message.length > 0) return code ? ` (${code}: ${message})` : ` (${message})`;
      }
    }
  } catch {
    // Ignore non-JSON bodies.
  }
  return "";
}

async function getJson(fetchImpl, url, signal) {
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GET ${new URL(url).pathname} failed with HTTP ${response.status}${errorSuffix(text)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`invalid JSON from ${new URL(url).pathname}: ${error.message}`);
  }
}

function demandCeilingFor(targets, modelId) {
  let ceiling = null;
  for (const target of targets) {
    if (
      isPlainObject(target) &&
      target.model_id === modelId &&
      isSafeUint(target.max_blended_micro_usd_per_mtok)
    ) {
      if (ceiling === null || target.max_blended_micro_usd_per_mtok > ceiling) {
        ceiling = target.max_blended_micro_usd_per_mtok;
      }
    }
  }
  return ceiling;
}

/** The active_hours_utc list that keeps the offer unpublished at nowMs, or null. */
function closedHours(config, offer, nowMs) {
  const hours = offer.active_hours_utc ?? config.provider.active_hours_utc;
  return hours && !isWithinHours(hours, nowMs) ? hours : null;
}

/** Remove these bids from the published manifest now, so that a later failed request cannot keep them up. */
function withdrawBids(config, manifestPath, isWithdrawn, publish) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    parseManifest(manifest);
  } catch {
    // Missing or unusable. The backend gate may still remember withdrawn bids, so clear those too.
    publish([]);
    return;
  }
  const bids = manifest.bids.filter((bid) => !isWithdrawn(bid));
  if (bids.length === manifest.bids.length) return;
  // Old bids keep the epoch they were signed for. Otherwise publish() has to know about the
  // withdrawal, or the backend gate could write these bids back.
  if (manifest.seq_epoch !== (config.provider.seq_epoch ?? 1)) writeManifest(manifestPath, manifest.seq_epoch, bids);
  else publish(bids);
}

/**
 * One pricing iteration: poll standing-demand and live offers for each
 * configured model, compute floor-safe quotes, sign ce-bid/v1 bids and
 * atomically write the manifest file. Offers outside their active hours or over
 * the daily cap are left out. Returns a summary of the quotes.
 * `publish` can replace the manifest write; it returns the offers it left out.
 */
export async function priceOnce(input) {
  const {
    config,
    signingKeyPath,
    manifestPath,
    state,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    fetchImpl = globalThis.fetch && fetchWithTimeout(requestTimeoutMs),
    now = () => Date.now(),
    signal,
    publish = (bids) => {
      writeManifest(manifestPath, config.provider.seq_epoch ?? 1, bids);
      return [];
    },
  } = input;
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is not available; Node.js 20+ is required");
  }
  const startedAtMs = now();
  const closedNow = new Set(
    config.offers.filter((offer) => closedHours(config, offer, startedAtMs)).map((offer) => offer.offer_id),
  );
  if (closedNow.size > 0) withdrawBids(config, manifestPath, (bid) => closedNow.has(bid?.offer_id), publish);
  const baseUrl = config.exchange.base_url.replace(/\/+$/, "");
  let capReason = null;
  if (config.provider.max_daily_requests !== undefined || config.provider.max_daily_tokens !== undefined) {
    const stats = await getJson(fetchImpl, `${baseUrl}/v1/exchange/stats?window=all`, signal);
    capReason = dailyCapReason({ config, stats, filePath: `${manifestPath}.daily-usage.json`, nowMs: now() });
    if (capReason) withdrawBids(config, manifestPath, () => true, publish);
  }
  const demandDoc = await getJson(fetchImpl, `${baseUrl}/v1/exchange/standing-demand`, signal);
  if (!isPlainObject(demandDoc) || !Array.isArray(demandDoc.targets)) {
    throw new Error("unexpected /v1/exchange/standing-demand response");
  }
  const activeTargets = demandDoc.active === true ? demandDoc.targets : [];

  const privateKey = loadSigningKey(signingKeyPath);
  const publicKeyB64 = publicKeyB64FromPrivateKey(privateKey);
  const ownOfferIds = new Set(config.offers.map((offer) => offer.offer_id));
  const offersCache = new Map();
  const signedBids = [];
  const summary = [];
  const closed = [];
  const issuedAtMs = now();
  const sessionState = state ?? createPricingState();

  for (const offer of config.offers) {
    const hours = closedHours(config, offer, issuedAtMs);
    const reason = hours ? `outside active_hours_utc (${hours.join(", ")})` : capReason;
    if (reason) {
      closed.push({ offer_id: offer.offer_id, reason });
      continue;
    }
    if (!offersCache.has(offer.model_id)) {
      const liveOffers = await getJson(
        fetchImpl,
        `${baseUrl}/v1/exchange/offers?model=${encodeURIComponent(offer.model_id)}`,
        signal,
      );
      if (!Array.isArray(liveOffers)) {
        throw new Error("unexpected /v1/exchange/offers response: expected an array");
      }
      offersCache.set(offer.model_id, liveOffers);
    }
    const liveOffers = offersCache.get(offer.model_id);
    const competitors = liveOffers.filter((live) => {
      if (!isPlainObject(live)) return false;
      if (ownOfferIds.has(live.offer_id)) return false;
      if (live.provider_slug === config.provider.slug) return false;
      return true;
    });
    const demandCeiling = demandCeilingFor(activeTargets, offer.model_id);
    const isPromo = offer.supply_class === "promo";
    let quote;
    let fixedFeeNanos = offer.fixed_fee_nanos;
    let upstreamFeeBpsIncluded = offer.upstream_fee_bps_included;
    if (isPromo) {
      const notes = [];
      if (
        offer.floors.min_input !== 0 ||
        offer.floors.min_cache_read !== 0 ||
        offer.floors.min_output !== 0 ||
        offer.fixed_fee_nanos !== 0 ||
        offer.upstream_fee_bps_included !== 0
      ) {
        notes.push("promo offer pricing forced to 0 across all rate and fee fields");
      }
      quote = {
        input_micro_usd_per_mtok: 0,
        cache_read_micro_usd_per_mtok: 0,
        cache_write_short_micro_usd_per_mtok: 0,
        cache_write_long_micro_usd_per_mtok: 0,
        output_micro_usd_per_mtok: 0,
        notes,
      };
      fixedFeeNanos = 0;
      upstreamFeeBpsIncluded = 0;
    } else {
      quote = computeQuote({
        floors: offer.floors,
        competitors,
        demandCeiling,
        undercutBps: config.pricing_loop.undercut_bps,
      });
    }

    // The exchange keeps a per-offer (seq_epoch, revision) high-water mark and rejects a
    // lower revision for the same seq_epoch, so derive revision from the clock in
    // microseconds: it keeps increasing across process restarts.
    const revision = Math.max(
      (sessionState.revisionByOffer.get(offer.offer_id) ?? 0) + 1,
      issuedAtMs * 1000,
    );
    sessionState.revisionByOffer.set(offer.offer_id, revision);

    const unsigned = {
      schema: BID_SCHEMA,
      provider_id: config.provider.provider_id,
      offer_id: offer.offer_id,
      model_id: offer.model_id,
      served_model: offer.served_model,
      metering_profile_id: offer.metering_profile_id,
      supply_class: offer.supply_class,
      publisher_mode: "pull",
      session_nonce: sessionState.sessionNonce,
      seq_epoch: config.provider.seq_epoch ?? 1,
      revision,
      issued_at_ms: issuedAtMs,
      valid_for_ms: config.pricing_loop.valid_for_ms,
      pricing: {
        input_micro_usd_per_mtok: quote.input_micro_usd_per_mtok,
        cache_read_micro_usd_per_mtok: quote.cache_read_micro_usd_per_mtok,
        cache_write_short_micro_usd_per_mtok: quote.cache_write_short_micro_usd_per_mtok,
        cache_write_long_micro_usd_per_mtok: quote.cache_write_long_micro_usd_per_mtok,
        output_micro_usd_per_mtok: quote.output_micro_usd_per_mtok,
        fixed_fee_nanos: fixedFeeNanos,
        upstream_fee_bps_included: upstreamFeeBpsIncluded,
      },
      media_token_cost: offer.media_token_cost,
      length_band: offer.length_band,
      supported_features: offer.supported_features,
      reasoning_efforts: offer.reasoning_efforts,
      precision: offer.precision,
      region: offer.region,
      data_collection: offer.data_collection,
      firm_cap_enforced: offer.firm_cap_enforced,
      service_class: offer.service_class,
      capacity: offer.capacity,
      promo: offer.promo ?? null,
    };
    const signed = signBid(privateKey, config.provider.kid, unsigned);
    // Self-check before publishing: the manifest we write must verify.
    verifySignedBid(
      { kid: config.provider.kid, purpose: "bid", pubkey_b64: publicKeyB64 },
      signed,
      issuedAtMs,
    );
    signedBids.push(signed);
    summary.push({
      offer_id: offer.offer_id,
      model_id: offer.model_id,
      revision,
      demand_ceiling_micro_usd_per_mtok: demandCeiling,
      competitor_count: competitors.length,
      pricing: {
        input_micro_usd_per_mtok: quote.input_micro_usd_per_mtok,
        cache_read_micro_usd_per_mtok: quote.cache_read_micro_usd_per_mtok,
        cache_write_short_micro_usd_per_mtok: quote.cache_write_short_micro_usd_per_mtok,
        cache_write_long_micro_usd_per_mtok: quote.cache_write_long_micro_usd_per_mtok,
        output_micro_usd_per_mtok: quote.output_micro_usd_per_mtok,
      },
      notes: quote.notes,
    });
  }

  const closedIds = new Set(closed.map((offer) => offer.offer_id));
  const heldBack = publish(signedBids).filter((offer) => !closedIds.has(offer.offer_id));
  const paused = [...closed, ...heldBack];
  const pausedIds = new Set(paused.map((offer) => offer.offer_id));
  const offers = summary.filter((offer) => !pausedIds.has(offer.offer_id));

  return {
    issued_at_ms: issuedAtMs,
    manifest_path: manifestPath,
    offer_count: offers.length,
    offers,
    paused,
  };
}

/** Atomically replace the manifest file (temp file + rename). */
export function writeManifest(manifestPath, seqEpoch, bids) {
  // Exchange Pull manifest shape: {"seq_epoch": N, "bids": [...]} (unknown fields are rejected).
  const manifest = { seq_epoch: seqEpoch, bids };
  try {
    writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  } catch (error) {
    throw new Error(`cannot write manifest ${manifestPath}: ${error.message}`);
  }
}

/**
 * Run pricing iterations forever (or `iterations` times). Errors are passed to
 * onError when looping; in `once` mode the error is thrown. Aborting
 * `options.signal` cancels the current request or sleep and ends the loop.
 */
export async function runPricingLoop(input, options = {}) {
  const once = options.once === true;
  const signal = options.signal;
  const intervalMs = options.intervalMs ?? input.config.pricing_loop.poll_interval_ms;
  const maxIterations = once ? 1 : options.iterations ?? Number.POSITIVE_INFINITY;
  const sleep = options.sleep ?? ((ms) => delay(ms, undefined, { signal }).catch(() => {}));
  const state = options.state ?? createPricingState();
  let iteration = 0;
  let last = null;
  while (iteration < maxIterations && !signal?.aborted) {
    iteration += 1;
    try {
      last = await priceOnce({ ...input, state, signal });
      if (options.onIteration) options.onIteration(last);
    } catch (error) {
      if (once) throw error;
      if (signal?.aborted) break;
      if (options.onError) options.onError(error);
    }
    if (iteration >= maxIterations) break;
    await sleep(intervalMs);
  }
  return last;
}
