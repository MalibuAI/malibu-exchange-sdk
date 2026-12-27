import { createHash } from "node:crypto";

import type { DetachedEnvelope, VerifiedEnvelope } from "./envelope.js";
import { verifyDetachedEnvelope } from "./envelope.js";
import { MalibuError } from "./errors.js";
import { isPlainObject } from "./jcs.js";
import type { KeyRing } from "./keys.js";
import {
  expectBooleanField,
  expectNumberField,
  expectObject,
  expectObjectField,
  expectOptionalNumberField,
  expectOptionalStringField,
  expectStringField,
} from "./values.js";

export const CORE_SCHEMA = "ce-receipt-core/v1";
export const BUYER_SCHEMA = "ce-receipt-buyer/v1";
export const PROVIDER_SCHEMA = "ce-receipt-provider/v1";
export const ADJUSTMENT_SCHEMA = "ce-receipt-adjustment/v1";

/** Token usage counters (OpenAPI `ReceiptUsage`). */
export interface ReceiptUsage {
  prompt_tokens: number;
  uncached_input_tokens: number;
  cache_read_tokens: number;
  cache_write_short_tokens: number;
  cache_write_long_tokens: number;
  visible_output_tokens: number;
  reasoning_output_tokens: number;
  clamped_uncached_input_tokens: number;
  clamped_cache_read_tokens: number;
  clamped_cache_write_short_tokens: number;
  clamped_cache_write_long_tokens: number;
  clamped_visible_output_tokens: number;
  clamped_reasoning_output_tokens: number;
}

/** Supplier split amounts in nanos (OpenAPI `ReceiptSplit`). */
export interface ReceiptSplit {
  input_nanos: number;
  cache_read_nanos: number;
  cache_write_short_nanos: number;
  cache_write_long_nanos: number;
  output_nanos: number;
  fixed_fee_nanos: number;
}

/** Settlement charge breakdown (OpenAPI `ReceiptCharge`). */
export interface ReceiptCharge {
  funding_source: string;
  fee_bps: number;
  raw_supplier_nanos: number;
  raw_fee_nanos: number;
  raw_total_nanos: number;
  buyer_debit_nanos: number;
  exchange_funding_nanos: number;
  supplier_credit_nanos: number;
  fee_nanos: number;
  cap_held_nanos: number;
}

/** Service timings (OpenAPI `ReceiptService`). */
export interface ReceiptService {
  ttft_ms: number | null;
  total_ms: number;
  tps_observed_milli: number | null;
}

/** Answer quality checks (OpenAPI `ReceiptAnswerChecks`). */
export interface ReceiptAnswerChecks {
  empty_answer: boolean;
  tool_call_status: string;
  structured_output_status: string;
  reasoning_dropped: boolean;
}

/** Core receipt payload (`ce-receipt-core/v1`, OpenAPI `ReceiptCoreV1`). */
export interface ReceiptCoreV1 {
  job_id: string;
  award_id: string;
  operation_group_id: string;
  settled_at_ms: number;
  execution_epoch: number;
  exchange_seq: number;
  buyer_ref: string;
  provider_id: string;
  provider_slug: string;
  offer_id: string;
  metering_profile_id: string;
  bid_sig_sha256: string;
  request_meta_sha256: string;
  match_audit_sha256: string;
  effective_max_tokens: number;
  model_id: string;
  served_model: string;
  supply_class: string;
  firm_cap_enforced: boolean;
  terminal_state: string;
  charge_source: string;
  usage: ReceiptUsage;
  split: ReceiptSplit;
  charge: ReceiptCharge;
  service: ReceiptService;
  answer_checks: ReceiptAnswerChecks;
}

/** Display price arithmetic (OpenAPI `BuyerPrice`). */
export interface BuyerPrice {
  input_display_nanos: number;
  cache_read_display_nanos: number;
  cache_write_short_display_nanos: number;
  cache_write_long_display_nanos: number;
  output_display_nanos: number;
  fixed_fee_display_nanos: number;
  cap_reduction_nanos: number;
  fee_rounding_nanos: number;
  total_nanos: number;
}

/** Buyer receipt payload (`ce-receipt-buyer/v1`, OpenAPI `ReceiptBuyerV1`). */
export interface ReceiptBuyerV1 {
  core_sha256: string;
  buyer_account_id: string;
  tag?: string | null;
  buyer_limit_nanos: number;
  authorized_nanos: number;
  buyer_price: BuyerPrice;
}

/** Provider receipt payload (`ce-receipt-provider/v1`, OpenAPI `ReceiptProviderV1`). */
export interface ReceiptProviderV1 {
  core_sha256: string;
  upstream_offer_id?: string | null;
  notice_epoch: number;
  notice_seq: number;
  settlement_mode: string;
  sub_provider_slug?: string | null;
  upstream_fee_bps_included: number;
}

/** Adjustment payload (`ce-receipt-adjustment/v1`, OpenAPI `ReceiptAdjustmentV1`). */
export interface ReceiptAdjustmentV1 {
  adjustment_id: string;
  operation_group_id: string;
  created_at_ms: number;
  original_job_id: string;
  original_core_sha256: string;
  direction: string;
  amount_nanos: number;
  reason_code: string;
  ticket_ref?: string | null;
}

/** Three detached envelopes of a settled request (OpenAPI `ReceiptBundle`). */
export interface ReceiptBundle {
  core_env: DetachedEnvelope;
  buyer_env: DetachedEnvelope;
  provider_env?: DetachedEnvelope | null;
}

/** A fully verified receipt bundle. */
export interface VerifiedReceipt {
  core: ReceiptCoreV1;
  buyer: ReceiptBuyerV1;
  provider: ReceiptProviderV1;
  /** Hex SHA-256 of the core envelope's signed bytes. */
  coreSha256: string;
  /** Exact signed canonical JCS bytes of the core envelope. */
  coreRawBytes: Uint8Array;
}

/** A verified adjustment envelope. */
export interface VerifiedAdjustment {
  adjustment: ReceiptAdjustmentV1;
  rawBytes: Uint8Array;
}

/** Hex SHA-256 of arbitrary bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const USAGE_FIELDS: (keyof ReceiptUsage)[] = [
  "prompt_tokens",
  "uncached_input_tokens",
  "cache_read_tokens",
  "cache_write_short_tokens",
  "cache_write_long_tokens",
  "visible_output_tokens",
  "reasoning_output_tokens",
  "clamped_uncached_input_tokens",
  "clamped_cache_read_tokens",
  "clamped_cache_write_short_tokens",
  "clamped_cache_write_long_tokens",
  "clamped_visible_output_tokens",
  "clamped_reasoning_output_tokens",
];

const SPLIT_FIELDS: (keyof ReceiptSplit)[] = [
  "input_nanos",
  "cache_read_nanos",
  "cache_write_short_nanos",
  "cache_write_long_nanos",
  "output_nanos",
  "fixed_fee_nanos",
];

const BUYER_PRICE_FIELDS: (keyof BuyerPrice)[] = [
  "input_display_nanos",
  "cache_read_display_nanos",
  "cache_write_short_display_nanos",
  "cache_write_long_display_nanos",
  "output_display_nanos",
  "fixed_fee_display_nanos",
  "cap_reduction_nanos",
  "fee_rounding_nanos",
  "total_nanos",
];

function decodeUsage(obj: Record<string, unknown>): ReceiptUsage {
  const usage = {} as ReceiptUsage;
  for (const field of USAGE_FIELDS) {
    usage[field] = expectNumberField(obj, field, "usage");
  }
  return usage;
}

function decodeSplit(obj: Record<string, unknown>): ReceiptSplit {
  const split = {} as ReceiptSplit;
  for (const field of SPLIT_FIELDS) {
    split[field] = expectNumberField(obj, field, "split");
  }
  return split;
}

function decodeCharge(obj: Record<string, unknown>): ReceiptCharge {
  return {
    funding_source: expectStringField(obj, "funding_source", "charge"),
    fee_bps: expectNumberField(obj, "fee_bps", "charge"),
    raw_supplier_nanos: expectNumberField(obj, "raw_supplier_nanos", "charge"),
    raw_fee_nanos: expectNumberField(obj, "raw_fee_nanos", "charge"),
    raw_total_nanos: expectNumberField(obj, "raw_total_nanos", "charge"),
    buyer_debit_nanos: expectNumberField(obj, "buyer_debit_nanos", "charge"),
    exchange_funding_nanos: expectNumberField(obj, "exchange_funding_nanos", "charge"),
    supplier_credit_nanos: expectNumberField(obj, "supplier_credit_nanos", "charge"),
    fee_nanos: expectNumberField(obj, "fee_nanos", "charge"),
    cap_held_nanos: expectNumberField(obj, "cap_held_nanos", "charge"),
  };
}

function decodeService(obj: Record<string, unknown>): ReceiptService {
  const ttft = expectOptionalNumberField(obj, "ttft_ms", "service");
  const tps = expectOptionalNumberField(obj, "tps_observed_milli", "service");
  return {
    ttft_ms: ttft ?? null,
    total_ms: expectNumberField(obj, "total_ms", "service"),
    tps_observed_milli: tps ?? null,
  };
}

function decodeAnswerChecks(obj: Record<string, unknown>): ReceiptAnswerChecks {
  return {
    empty_answer: expectBooleanField(obj, "empty_answer", "answer_checks"),
    tool_call_status: expectStringField(obj, "tool_call_status", "answer_checks"),
    structured_output_status: expectStringField(obj, "structured_output_status", "answer_checks"),
    reasoning_dropped: expectBooleanField(obj, "reasoning_dropped", "answer_checks"),
  };
}

function decodeCore(parsed: Record<string, unknown>): ReceiptCoreV1 {
  const what = "core_env";
  return {
    job_id: expectStringField(parsed, "job_id", what),
    award_id: expectStringField(parsed, "award_id", what),
    operation_group_id: expectStringField(parsed, "operation_group_id", what),
    settled_at_ms: expectNumberField(parsed, "settled_at_ms", what),
    execution_epoch: expectNumberField(parsed, "execution_epoch", what),
    exchange_seq: expectNumberField(parsed, "exchange_seq", what),
    buyer_ref: expectStringField(parsed, "buyer_ref", what),
    provider_id: expectStringField(parsed, "provider_id", what),
    provider_slug: expectStringField(parsed, "provider_slug", what),
    offer_id: expectStringField(parsed, "offer_id", what),
    metering_profile_id: expectStringField(parsed, "metering_profile_id", what),
    bid_sig_sha256: expectStringField(parsed, "bid_sig_sha256", what),
    request_meta_sha256: expectStringField(parsed, "request_meta_sha256", what),
    match_audit_sha256: expectStringField(parsed, "match_audit_sha256", what),
    effective_max_tokens: expectNumberField(parsed, "effective_max_tokens", what),
    model_id: expectStringField(parsed, "model_id", what),
    served_model: expectStringField(parsed, "served_model", what),
    supply_class: expectStringField(parsed, "supply_class", what),
    firm_cap_enforced: expectBooleanField(parsed, "firm_cap_enforced", what),
    terminal_state: expectStringField(parsed, "terminal_state", what),
    charge_source: expectStringField(parsed, "charge_source", what),
    usage: decodeUsage(expectObjectField(parsed, "usage", what)),
    split: decodeSplit(expectObjectField(parsed, "split", what)),
    charge: decodeCharge(expectObjectField(parsed, "charge", what)),
    service: decodeService(expectObjectField(parsed, "service", what)),
    answer_checks: decodeAnswerChecks(expectObjectField(parsed, "answer_checks", what)),
  };
}

function decodeBuyer(parsed: Record<string, unknown>): ReceiptBuyerV1 {
  const what = "buyer_env";
  const priceObj = expectObjectField(parsed, "buyer_price", what);
  const price = {} as BuyerPrice;
  for (const field of BUYER_PRICE_FIELDS) {
    price[field] = expectNumberField(priceObj, field, "buyer_price");
  }
  const buyer: ReceiptBuyerV1 = {
    core_sha256: expectStringField(parsed, "core_sha256", what),
    buyer_account_id: expectStringField(parsed, "buyer_account_id", what),
    buyer_limit_nanos: expectNumberField(parsed, "buyer_limit_nanos", what),
    authorized_nanos: expectNumberField(parsed, "authorized_nanos", what),
    buyer_price: price,
  };
  const tag = expectOptionalStringField(parsed, "tag", what);
  if (tag !== undefined) {
    buyer.tag = tag;
  }
  return buyer;
}

function decodeProvider(parsed: Record<string, unknown>): ReceiptProviderV1 {
  const what = "provider_env";
  const provider: ReceiptProviderV1 = {
    core_sha256: expectStringField(parsed, "core_sha256", what),
    notice_epoch: expectNumberField(parsed, "notice_epoch", what),
    notice_seq: expectNumberField(parsed, "notice_seq", what),
    settlement_mode: expectStringField(parsed, "settlement_mode", what),
    upstream_fee_bps_included: expectNumberField(parsed, "upstream_fee_bps_included", what),
  };
  const upstream = expectOptionalStringField(parsed, "upstream_offer_id", what);
  if (upstream !== undefined) {
    provider.upstream_offer_id = upstream;
  }
  const subProvider = expectOptionalStringField(parsed, "sub_provider_slug", what);
  if (subProvider !== undefined) {
    provider.sub_provider_slug = subProvider;
  }
  return provider;
}

function decodeAdjustment(parsed: Record<string, unknown>): ReceiptAdjustmentV1 {
  const what = "adjustment";
  const adjustment: ReceiptAdjustmentV1 = {
    adjustment_id: expectStringField(parsed, "adjustment_id", what),
    operation_group_id: expectStringField(parsed, "operation_group_id", what),
    created_at_ms: expectNumberField(parsed, "created_at_ms", what),
    original_job_id: expectStringField(parsed, "original_job_id", what),
    original_core_sha256: expectStringField(parsed, "original_core_sha256", what),
    direction: expectStringField(parsed, "direction", what),
    amount_nanos: expectNumberField(parsed, "amount_nanos", what),
    reason_code: expectStringField(parsed, "reason_code", what),
  };
  const ticket = expectOptionalStringField(parsed, "ticket_ref", what);
  if (ticket !== undefined) {
    adjustment.ticket_ref = ticket;
  }
  return adjustment;
}

function bigSum(parts: number[], what: string): bigint {
  let total = 0n;
  for (const part of parts) {
    total += BigInt(part);
  }
  if (total < 0n) {
    throw new MalibuError("arithmetic_check", `${what} is negative`);
  }
  return total;
}

/**
 * Verify a receipt bundle against `ring` at `refTimeMs`.
 *
 * Enforces every rule in `spec/receipt-verification.md` section 5:
 * 1. `buyer.core_sha256 == hex(SHA256(core_raw_jcs_bytes))`
 * 2. `provider.core_sha256 == hex(SHA256(core_raw_jcs_bytes))`
 * 3. split sum equals `core.charge.raw_supplier_nanos`
 * 4. buyer display sum plus rounding equals `total_nanos` and matches
 *    `core.charge.buyer_debit_nanos`
 * 5. `total_nanos <= buyer.authorized_nanos`
 * 6. role isolation (no buyer fields in core, no upstream fields in buyer)
 */
export function verifyReceiptBundle(
  ring: KeyRing,
  bundle: ReceiptBundle | Record<string, unknown>,
  refTimeMs: number = Date.now(),
): VerifiedReceipt {
  const rawBundle: unknown = bundle;
  if (!isPlainObject(rawBundle)) {
    throw new MalibuError("invalid_payload", "receipt bundle must be an object");
  }
  const providerEnvelopeRaw = rawBundle["provider_env"];
  if (providerEnvelopeRaw === undefined || providerEnvelopeRaw === null) {
    throw new MalibuError("missing_provider_envelope", "receipt bundle is missing provider_env");
  }

  const coreEnv: VerifiedEnvelope = verifyDetachedEnvelope(ring, rawBundle["core_env"], CORE_SCHEMA, refTimeMs);
  const buyerEnv: VerifiedEnvelope = verifyDetachedEnvelope(ring, rawBundle["buyer_env"], BUYER_SCHEMA, refTimeMs);
  const providerEnv: VerifiedEnvelope = verifyDetachedEnvelope(
    ring,
    providerEnvelopeRaw,
    PROVIDER_SCHEMA,
    refTimeMs,
  );

  // Role isolation is checked on the raw signed JSON objects, before typed decoding.
  for (const field of ["buyer_account_id", "tag"]) {
    if (Object.hasOwn(coreEnv.parsed, field)) {
      throw new MalibuError("role_isolation", `core payload must not contain \`${field}\``);
    }
  }
  for (const field of ["upstream_offer_id", "sub_provider_slug", "upstream_fee_bps_included"]) {
    if (Object.hasOwn(buyerEnv.parsed, field)) {
      throw new MalibuError("role_isolation", `buyer payload must not contain \`${field}\``);
    }
  }

  const core = decodeCore(coreEnv.parsed);
  const buyer = decodeBuyer(buyerEnv.parsed);
  const provider = decodeProvider(providerEnv.parsed);

  const coreSha256 = sha256Hex(coreEnv.rawBytes);
  if (buyer.core_sha256 !== coreSha256) {
    throw new MalibuError(
      "core_sha256_mismatch",
      `buyer.core_sha256 ${buyer.core_sha256} != sha256(core) ${coreSha256}`,
    );
  }
  if (provider.core_sha256 !== coreSha256) {
    throw new MalibuError(
      "core_sha256_mismatch",
      `provider.core_sha256 ${provider.core_sha256} != sha256(core) ${coreSha256}`,
    );
  }

  const splitSum = bigSum(
    [
      core.split.input_nanos,
      core.split.cache_read_nanos,
      core.split.cache_write_short_nanos,
      core.split.cache_write_long_nanos,
      core.split.output_nanos,
      core.split.fixed_fee_nanos,
    ],
    "split sum",
  );
  if (splitSum !== BigInt(core.charge.raw_supplier_nanos)) {
    throw new MalibuError(
      "arithmetic_check",
      `split sum ${splitSum} != charge.raw_supplier_nanos ${core.charge.raw_supplier_nanos}`,
    );
  }

  const displayBase = bigSum(
    [
      buyer.buyer_price.input_display_nanos,
      buyer.buyer_price.cache_read_display_nanos,
      buyer.buyer_price.cache_write_short_display_nanos,
      buyer.buyer_price.cache_write_long_display_nanos,
      buyer.buyer_price.output_display_nanos,
      buyer.buyer_price.fixed_fee_display_nanos,
    ],
    "display sum",
  );
  const displayTotal = displayBase + BigInt(buyer.buyer_price.fee_rounding_nanos);
  if (displayTotal !== BigInt(buyer.buyer_price.total_nanos)) {
    throw new MalibuError(
      "arithmetic_check",
      `display sum + fee_rounding_nanos ${displayTotal} != buyer_price.total_nanos ${buyer.buyer_price.total_nanos}`,
    );
  }
  if (buyer.buyer_price.total_nanos !== core.charge.buyer_debit_nanos) {
    throw new MalibuError(
      "arithmetic_check",
      `buyer_price.total_nanos ${buyer.buyer_price.total_nanos} != charge.buyer_debit_nanos ${core.charge.buyer_debit_nanos}`,
    );
  }
  if (buyer.buyer_price.total_nanos > buyer.authorized_nanos) {
    throw new MalibuError(
      "arithmetic_check",
      `buyer_price.total_nanos ${buyer.buyer_price.total_nanos} > buyer.authorized_nanos ${buyer.authorized_nanos}`,
    );
  }

  return { core, buyer, provider, coreSha256, coreRawBytes: coreEnv.rawBytes };
}

/** Verify a single adjustment envelope against `ring` at `refTimeMs`. */
export function verifyAdjustment(
  ring: KeyRing,
  envelope: unknown,
  refTimeMs: number = Date.now(),
): VerifiedAdjustment {
  const verified = verifyDetachedEnvelope(ring, envelope, ADJUSTMENT_SCHEMA, refTimeMs);
  const adjustment = decodeAdjustment(verified.parsed);
  return { adjustment, rawBytes: verified.rawBytes };
}

/** Verify a list of adjustment envelopes, rejecting duplicate `adjustment_id`s. */
export function verifyAdjustments(
  ring: KeyRing,
  envelopes: Array<DetachedEnvelope | Record<string, unknown>>,
  refTimeMs: number = Date.now(),
): VerifiedAdjustment[] {
  const seen = new Set<string>();
  const out: VerifiedAdjustment[] = [];
  for (const envelope of envelopes) {
    const verified = verifyAdjustment(ring, envelope, refTimeMs);
    if (seen.has(verified.adjustment.adjustment_id)) {
      throw new MalibuError(
        "invalid_payload",
        `duplicate adjustment_id ${verified.adjustment.adjustment_id}`,
      );
    }
    seen.add(verified.adjustment.adjustment_id);
    out.push(verified);
  }
  return out;
}
