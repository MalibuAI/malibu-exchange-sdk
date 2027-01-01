import fs from "node:fs";

import { writeFileAtomic } from "./atomic-file.mjs";
import { isPlainObject, isSafeUint } from "./jcs.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const COUNTERS = ["requests", "tokens"];

const utcDay = (ms) => Math.floor(ms / DAY_MS);
const isCounters = (value) => isPlainObject(value) && COUNTERS.every((name) => isSafeUint(value[name]));

/** All-time settled volume of one provider, or null while the exchange lists no row for it. */
function readTotals(stats, slug, nowMs) {
  const invalid = new Error("unexpected /v1/exchange/stats response");
  if (!isPlainObject(stats) || !isSafeUint(stats.generated_at_ms) || !Array.isArray(stats.by_provider)) throw invalid;
  // A time far ahead would be saved as today and keep a reached cap in place for days.
  if (stats.generated_at_ms > nowMs + DAY_MS) throw invalid;
  const row = stats.by_provider.find((provider) => provider?.provider_slug === slug);
  if (row === undefined) return null;
  // input_tokens leaves out the cached ones.
  const totals = { requests: row.requests, tokens: row.input_tokens + row.cached_tokens + row.output_tokens };
  if (!isCounters(totals)) throw invalid;
  return totals;
}

const isState = (value) =>
  isPlainObject(value) &&
  isSafeUint(value.generated_at_ms) &&
  isCounters(value.used) &&
  (value.total === null || isCounters(value.total));

function readState(filePath, source) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  let state = null;
  try {
    state = JSON.parse(text);
  } catch {
    // Reported below.
  }
  if (!isState(state)) {
    // Starting over silently would allow a second full cap today.
    throw new Error(`${filePath} is damaged; delete it to restart today's count from zero`);
  }
  return state.source === source ? state : null;
}

/** Add what was sold since the previous reading. The first reading of a UTC day starts from zero. */
function nextState(previous, totals, generatedAtMs) {
  const total = totals ?? previous?.total ?? null;
  const sameDay = previous && utcDay(previous.generated_at_ms) === utcDay(generatedAtMs);
  const used = { requests: 0, tokens: 0 };
  if (sameDay) {
    for (const name of COUNTERS) {
      // A total that falls counts as no sales, and later sales still count.
      const sold = previous.total ? Math.max(0, total[name] - previous.total[name]) : 0;
      used[name] = previous.used[name] + sold;
    }
  }
  return { generated_at_ms: generatedAtMs, used, total };
}

/**
 * Why the provider's daily cap keeps every offer unpublished, or null. Today's usage adds up
 * the increases of the all-time totals in GET /v1/exchange/stats?window=all. It is kept in
 * filePath, so that a restart does not reset it.
 */
export function dailyCapReason({ config, stats, filePath, nowMs }) {
  const { slug, max_daily_requests, max_daily_tokens } = config.provider;
  const source = `${config.exchange.base_url.replace(/\/+$/, "")} ${slug}`;
  const totals = readTotals(stats, slug, nowMs);
  let state = readState(filePath, source);
  // The day comes from the exchange: a response cached before midnight still belongs to yesterday.
  if (!state || stats.generated_at_ms > state.generated_at_ms) {
    state = nextState(state, totals, stats.generated_at_ms);
    writeFileAtomic(filePath, `${JSON.stringify({ source, ...state }, null, 2)}\n`);
  }

  const limits = { requests: max_daily_requests, tokens: max_daily_tokens };
  for (const name of COUNTERS) {
    if (limits[name] !== undefined && state.used[name] >= limits[name]) {
      return `max_daily_${name} reached (${state.used[name]} of ${limits[name]}), resumes after 00:00 UTC`;
    }
  }
  return null;
}
