import fs from "node:fs";

import { isPlainObject, isSafeUint } from "./jcs.mjs";
import { parseWindow } from "./schedule.mjs";

function fail(path, message) {
  throw new Error(`invalid config: ${path} ${message}`);
}

function requireObject(obj, key, path) {
  const value = obj[key];
  if (!isPlainObject(value)) {
    fail(path ? `${path}.${key}` : key, "must be a JSON object");
  }
  return value;
}

function requireString(obj, key, path) {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) {
    fail(path ? `${path}.${key}` : key, "must be a non-empty string");
  }
  return value;
}

function requireUint(obj, key, path, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const value = obj[key];
  if (!isSafeUint(value) || value < min || value > max) {
    fail(path ? `${path}.${key}` : key, `must be an integer in [${min}, ${max}]`);
  }
  return value;
}

function requireBool(obj, key, path) {
  const value = obj[key];
  if (typeof value !== "boolean") {
    fail(path ? `${path}.${key}` : key, "must be a boolean");
  }
  return value;
}

function requireStringArray(obj, key, path) {
  const value = obj[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    fail(path ? `${path}.${key}` : key, "must be an array of strings");
  }
  return value;
}

function rejectUnknownKeys(obj, allowed, path) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      fail(path ? `${path}.${key}` : key, "is not a recognised setting");
    }
  }
}

function requireHttpUrl(obj, key, path) {
  const value = requireString(obj, key, path);
  let parsedUrl;
  try {
    parsedUrl = new URL(value);
  } catch {
    fail(`${path}.${key}`, "must be a valid URL");
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    fail(`${path}.${key}`, "must use http or https");
  }
  return parsedUrl;
}

function validateBackend(backend, path) {
  rejectUnknownKeys(
    backend,
    new Set(["engine", "base_url", "api_key_env", "health_path", "require_cache_report"]),
    path,
  );
  if (!["vllm", "sglang", "openai"].includes(backend.engine)) {
    fail(`${path}.engine`, "must be vllm, sglang or openai");
  }
  const url = requireHttpUrl(backend, "base_url", path);
  // fetch() quotes a URL with credentials in its error, which would log the password.
  if (url.username || url.password || /[?#\s]/.test(backend.base_url)) {
    fail(`${path}.base_url`, "must not contain credentials, a query, a fragment or whitespace");
  }
  if (/\/v1\/*$/.test(url.pathname)) {
    fail(`${path}.base_url`, "must be the server root, without /v1");
  }
  // The value is not quoted: it may be a key pasted in place of the variable name.
  if (backend.api_key_env !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(backend.api_key_env)) {
    fail(`${path}.api_key_env`, "must be the name of an environment variable");
  }
  if (backend.health_path !== undefined && !/^\/[^?#\s]*$/.test(backend.health_path)) {
    fail(`${path}.health_path`, 'must start with "/" and not contain a query, a fragment or whitespace');
  }
  if (backend.require_cache_report !== undefined) {
    requireBool(backend, "require_cache_report", path);
  }
}

function validateActiveHours(windows, path) {
  if (!Array.isArray(windows) || windows.length === 0) {
    fail(path, 'must be a non-empty array of "HH:MM-HH:MM" windows');
  }
  for (const window of windows) {
    if (typeof window !== "string" || !parseWindow(window)) {
      fail(path, `has an invalid window ${JSON.stringify(window)}; use "HH:MM-HH:MM" with different start and end`);
    }
  }
}

function validatePricingFloors(floors, path) {
  rejectUnknownKeys(floors, new Set(["min_input", "min_cache_read", "min_output"]), path);
  requireUint(floors, "min_input", path);
  requireUint(floors, "min_cache_read", path);
  requireUint(floors, "min_output", path);
}

function validatePromo(promo, path) {
  if (promo === null) return;
  if (!isPlainObject(promo)) {
    fail(path, "must be null or a promo object");
  }
  rejectUnknownKeys(
    promo,
    new Set([
      "sponsor",
      "promo_id",
      "shared_quota_pool_id",
      "total_requests_remaining",
      "per_buyer_daily_requests",
      "quota_reset_at_ms",
    ]),
    path,
  );
  if (promo.sponsor !== "provider") {
    fail(`${path}.sponsor`, 'must be "provider"');
  }
  requireString(promo, "promo_id", path);
  requireString(promo, "shared_quota_pool_id", path);
  requireUint(promo, "total_requests_remaining", path);
  requireUint(promo, "per_buyer_daily_requests", path);
  requireUint(promo, "quota_reset_at_ms", path);
}

function validateOffer(offer, index) {
  const path = `offers[${index}]`;
  if (!isPlainObject(offer)) {
    fail(path, "must be a JSON object");
  }
  rejectUnknownKeys(
    offer,
    new Set([
      "offer_id",
      "model_id",
      "served_model",
      "metering_profile_id",
      "supply_class",
      "publisher_mode",
      "region",
      "precision",
      "data_collection",
      "firm_cap_enforced",
      "floors",
      "fixed_fee_nanos",
      "upstream_fee_bps_included",
      "media_token_cost",
      "length_band",
      "supported_features",
      "reasoning_efforts",
      "service_class",
      "capacity",
      "promo",
      "backend",
      "active_hours_utc",
    ]),
    path,
  );
  requireString(offer, "offer_id", path);
  requireString(offer, "model_id", path);
  requireString(offer, "served_model", path);
  requireString(offer, "metering_profile_id", path);
  if (!["promo", "spot", "fallback"].includes(offer.supply_class)) {
    fail(`${path}.supply_class`, "must be promo, spot or fallback");
  }
  if (offer.publisher_mode !== undefined && offer.publisher_mode !== "pull") {
    fail(`${path}.publisher_mode`, 'must be "pull" (this starter kit is for Mode B Pull)');
  }
  requireString(offer, "region", path);
  requireString(offer, "precision", path);
  if (!["allow", "deny"].includes(offer.data_collection)) {
    fail(`${path}.data_collection`, "must be allow or deny");
  }
  requireBool(offer, "firm_cap_enforced", path);

  validatePricingFloors(requireObject(offer, "floors", path), `${path}.floors`);
  requireUint(offer, "fixed_fee_nanos", path);
  requireUint(offer, "upstream_fee_bps_included", path, { max: 10000 });

  const media = requireObject(offer, "media_token_cost", path);
  rejectUnknownKeys(media, new Set(["image_max_tokens_per_item"]), `${path}.media_token_cost`);
  requireUint(media, "image_max_tokens_per_item", `${path}.media_token_cost`);

  const band = requireObject(offer, "length_band", path);
  rejectUnknownKeys(
    band,
    new Set(["min_prompt_tokens", "max_prompt_tokens", "max_output_tokens"]),
    `${path}.length_band`,
  );
  const minPrompt = requireUint(band, "min_prompt_tokens", `${path}.length_band`);
  const maxPrompt = requireUint(band, "max_prompt_tokens", `${path}.length_band`);
  requireUint(band, "max_output_tokens", `${path}.length_band`);
  if (minPrompt > maxPrompt) {
    fail(`${path}.length_band.min_prompt_tokens`, "must be <= max_prompt_tokens");
  }

  requireStringArray(offer, "supported_features", path);
  requireStringArray(offer, "reasoning_efforts", path);

  const service = requireObject(offer, "service_class", path);
  rejectUnknownKeys(service, new Set(["ttft_ms", "completion_ms", "tps_target"]), `${path}.service_class`);
  requireUint(service, "ttft_ms", `${path}.service_class`);
  requireUint(service, "completion_ms", `${path}.service_class`);
  requireUint(service, "tps_target", `${path}.service_class`);

  const capacity = requireObject(offer, "capacity", path);
  rejectUnknownKeys(capacity, new Set(["max_concurrent_streams", "max_tps"]), `${path}.capacity`);
  requireUint(capacity, "max_concurrent_streams", `${path}.capacity`);
  requireUint(capacity, "max_tps", `${path}.capacity`);

  if (offer.promo !== undefined) {
    validatePromo(offer.promo, `${path}.promo`);
  }
  if (offer.backend !== undefined) {
    validateBackend(requireObject(offer, "backend", path), `${path}.backend`);
  }
  if (offer.active_hours_utc !== undefined) {
    validateActiveHours(offer.active_hours_utc, `${path}.active_hours_utc`);
  }
}

/** Validate a parsed config object; throws a descriptive Error on failure. */
export function validateConfig(config) {
  if (!isPlainObject(config)) {
    throw new Error("invalid config: root must be a JSON object");
  }
  rejectUnknownKeys(config, new Set(["provider", "exchange", "server", "pricing_loop", "offers"]), "");

  const provider = requireObject(config, "provider", "");
  rejectUnknownKeys(
    provider,
    new Set([
      "provider_id",
      "slug",
      "kid",
      "signing_key_path",
      "manifest_path",
      "seq_epoch",
      "active_hours_utc",
      "max_daily_requests",
      "max_daily_tokens",
    ]),
    "provider",
  );
  requireString(provider, "provider_id", "provider");
  requireString(provider, "slug", "provider");
  requireString(provider, "kid", "provider");
  requireString(provider, "signing_key_path", "provider");
  requireString(provider, "manifest_path", "provider");
  if (provider.seq_epoch !== undefined) {
    requireUint(provider, "seq_epoch", "provider", { min: 1 });
  }
  if (provider.active_hours_utc !== undefined) {
    validateActiveHours(provider.active_hours_utc, "provider.active_hours_utc");
  }
  for (const key of ["max_daily_requests", "max_daily_tokens"]) {
    if (provider[key] !== undefined) requireUint(provider, key, "provider", { min: 1 });
  }

  const exchange = requireObject(config, "exchange", "");
  rejectUnknownKeys(exchange, new Set(["base_url", "refresh_token_env"]), "exchange");
  requireHttpUrl(exchange, "base_url", "exchange");
  if (exchange.refresh_token_env !== undefined) {
    requireString(exchange, "refresh_token_env", "exchange");
  }

  const server = requireObject(config, "server", "");
  rejectUnknownKeys(
    server,
    new Set(["host", "port", "tls", "allow_insecure_http"]),
    "server",
  );
  requireString(server, "host", "server");
  requireUint(server, "port", "server", { max: 65535 });
  const allowInsecure = server.allow_insecure_http === true;
  if (server.allow_insecure_http !== undefined) {
    requireBool(server, "allow_insecure_http", "server");
  }
  if (server.tls === null || server.tls === undefined) {
    if (!allowInsecure) {
      throw new Error(
        "invalid config: server.tls.cert_path and server.tls.key_path are required unless server.allow_insecure_http is true (local testing only)",
      );
    }
  } else {
    if (!isPlainObject(server.tls)) {
      fail("server.tls", "must be an object or null");
    }
    rejectUnknownKeys(server.tls, new Set(["cert_path", "key_path"]), "server.tls");
    requireString(server.tls, "cert_path", "server.tls");
    requireString(server.tls, "key_path", "server.tls");
  }

  const loop = requireObject(config, "pricing_loop", "");
  rejectUnknownKeys(
    loop,
    new Set(["poll_interval_ms", "undercut_bps", "valid_for_ms", "drain_wait_ms"]),
    "pricing_loop",
  );
  requireUint(loop, "poll_interval_ms", "pricing_loop", { min: 100 });
  requireUint(loop, "undercut_bps", "pricing_loop", { max: 10000 });
  requireUint(loop, "valid_for_ms", "pricing_loop", { min: 5000, max: 3600000 });
  if (loop.drain_wait_ms !== undefined) {
    requireUint(loop, "drain_wait_ms", "pricing_loop", { max: 3600000 });
  }

  if (!Array.isArray(config.offers) || config.offers.length === 0) {
    fail("offers", "must be a non-empty array");
  }
  if (config.offers.length > 500) {
    fail("offers", "must contain at most 500 entries");
  }
  const seenIds = new Set();
  config.offers.forEach((offer, index) => {
    validateOffer(offer, index);
    if (!offer.offer_id.startsWith(`${provider.slug}:`)) {
      fail(`offers[${index}].offer_id`, `must start with "${provider.slug}:"`);
    }
    if (seenIds.has(offer.offer_id)) {
      fail(`offers[${index}].offer_id`, `duplicates ${JSON.stringify(offer.offer_id)}`);
    }
    seenIds.add(offer.offer_id);
  });
  return config;
}

/** Read a bearer token from the environment. The error holds only `label`, never the value. */
export function readTokenEnv(name, label, env = process.env) {
  const token = env[name]?.trim() ?? "";
  // fetch() quotes a malformed header value in its error, which would log the token.
  if (!/^[\x21-\x7e]+$/.test(token)) {
    throw new Error(`${label} must hold a single-line token`);
  }
  return token;
}

/** Load and validate a config file. */
export function loadConfig(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    throw new Error(`cannot read config ${filePath}: ${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`config ${filePath} is not valid JSON: ${error.message}`);
  }
  return validateConfig(parsed);
}
