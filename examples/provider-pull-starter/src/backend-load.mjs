// Names read from vLLM 0.8.5 to 0.36.0 and SGLang 0.4.6 to 1.0.1. The first name present
// wins. vLLM renamed its KV gauge in 0.9.2 and exports both by default until 0.10.2. The old one goes first:
// before 0.11.1 the new one can keep a stale value per API server process.
const GAUGES = {
  vllm: {
    waiting: ["vllm:num_requests_waiting"],
    kvCache: ["vllm:gpu_cache_usage_perc", "vllm:kv_cache_usage_perc"],
  },
  sglang: {
    waiting: ["sglang:num_queue_reqs"],
    kvCache: ["sglang:token_usage"],
  },
};

// Load is a fraction of the configured limit. Capacity shrinks between EASE_LOAD and 1, an
// offer pauses above 1, and a paused offer resumes at EASE_LOAD, so it cannot flap in between.
const EASE_LOAD = 0.8;

const METRICS_HINT = "check backend.engine, that SGLang runs with --enable-metrics and vLLM without --disable-log-stats";

/**
 * Highest value across all series of the first gauge present. The maximum, not the sum:
 * SGLang exports a total next to its per-priority parts.
 */
function readGauge(text, names) {
  for (const name of names) {
    const samples = [...text.matchAll(new RegExp(`^${name}(?:\\{.*\\})?[ \\t]+(\\S+)`, "gm"))];
    if (samples.length === 0) continue;
    const value = Math.max(...samples.map((sample) => Number(sample[1])));
    if (Number.isFinite(value)) return value;
    break;
  }
  throw new Error(`metrics have no usable ${names.join(" or ")}; ${METRICS_HINT}`);
}

async function getMetrics(fetchImpl, url, signal) {
  const { pathname } = new URL(url);
  let response;
  let text;
  try {
    response = await fetchImpl(url, { signal, redirect: "manual" });
    text = await response.text();
  } catch (error) {
    throw new Error(`GET ${pathname} failed (${error.cause?.code ?? error.cause?.message ?? error.message})`);
  }
  if (!response.ok) {
    throw new Error(`GET ${pathname} returned HTTP ${response.status}; ${METRICS_HINT}`);
  }
  return text;
}

/** The threshold closest to its limit, or furthest over it. */
function measureLoad(backend, text) {
  const gauges = GAUGES[backend.engine];
  const maxWaiting = backend.pause_above_waiting_requests;
  const maxKvPct = backend.pause_above_kv_cache_pct;
  const loads = [];
  if (maxWaiting !== undefined) {
    const waiting = readGauge(text, gauges.waiting);
    loads.push({
      load: waiting === 0 ? 0 : waiting / maxWaiting,
      detail: `${waiting} requests waiting (limit ${maxWaiting})`,
    });
  }
  if (maxKvPct !== undefined) {
    // Both engines report a 0 to 1 ratio, despite "perc" in the vLLM name.
    const usage = readGauge(text, gauges.kvCache);
    loads.push({
      load: usage / (maxKvPct / 100),
      detail: `KV cache ${(usage * 100).toFixed(1)}% full (limit ${maxKvPct}%)`,
    });
  }
  return loads.reduce((worst, next) => (next.load > worst.load ? next : worst));
}

/**
 * Check every offer with a pause_above_* limit, reading each metrics URL once. Returns a Map
 * of offer_id to { pauseReason } or { scale, detail }. Never rejects.
 *
 * `overloaded` holds the paused offer ids between calls. Unreadable metrics pause an offer but
 * leave the set alone, so one failed read does not hold back an offer that was published.
 */
export async function checkBackendLoads(offers, overloaded, fetchImpl, signal) {
  const metrics = new Map();
  const results = new Map();
  await Promise.all(
    offers.map(async ({ offer_id, backend }) => {
      if (backend?.pause_above_waiting_requests === undefined && backend?.pause_above_kv_cache_pct === undefined) return;
      const url = `${backend.base_url.replace(/\/+$/, "")}${backend.metrics_path ?? "/metrics"}`;
      if (!metrics.has(url)) metrics.set(url, getMetrics(fetchImpl, url, signal));
      try {
        const { load, detail } = measureLoad(backend, await metrics.get(url));
        if (load > 1) overloaded.add(offer_id);
        else if (load <= EASE_LOAD) overloaded.delete(offer_id);
        if (overloaded.has(offer_id)) {
          const waitingToResume = load > 1 ? "" : `; resumes at ${EASE_LOAD * 100}% of the limit`;
          results.set(offer_id, { pauseReason: `${detail}${waitingToResume}` });
        } else {
          results.set(offer_id, { scale: Math.min(1, (1 - load) / (1 - EASE_LOAD)), detail });
        }
      } catch (error) {
        results.set(offer_id, { pauseReason: error.message });
      }
    }),
  );
  return results;
}

/** Shrink max_concurrent_streams, but never to 0: only a pause withdraws the offer. */
export function scaleCapacity(capacity, scale) {
  const streams = capacity.max_concurrent_streams;
  return {
    ...capacity,
    max_concurrent_streams: Math.min(streams, Math.max(1, Math.floor(streams * scale))),
  };
}
