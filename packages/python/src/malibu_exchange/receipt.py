"""Receipt bundle verification: binding, arithmetic and role isolation."""

from __future__ import annotations

import hashlib
import time
from dataclasses import dataclass
from typing import Any, Mapping, TypedDict

from .envelope import VerifiedEnvelope, verify_detached_envelope
from .errors import MalibuError
from .keys import KeyRing
from .values import (
    expect_boolean_field,
    expect_number_field,
    expect_object_field,
    expect_optional_number_field,
    expect_optional_string_field,
    expect_string_field,
)

CORE_SCHEMA = "ce-receipt-core/v1"
BUYER_SCHEMA = "ce-receipt-buyer/v1"
PROVIDER_SCHEMA = "ce-receipt-provider/v1"
ADJUSTMENT_SCHEMA = "ce-receipt-adjustment/v1"


def _now_ms() -> int:
    return int(time.time() * 1000)


class ReceiptUsage(TypedDict):
    prompt_tokens: int
    uncached_input_tokens: int
    cache_read_tokens: int
    cache_write_short_tokens: int
    cache_write_long_tokens: int
    visible_output_tokens: int
    reasoning_output_tokens: int
    clamped_uncached_input_tokens: int
    clamped_cache_read_tokens: int
    clamped_cache_write_short_tokens: int
    clamped_cache_write_long_tokens: int
    clamped_visible_output_tokens: int
    clamped_reasoning_output_tokens: int


class ReceiptSplit(TypedDict):
    input_nanos: int
    cache_read_nanos: int
    cache_write_short_nanos: int
    cache_write_long_nanos: int
    output_nanos: int
    fixed_fee_nanos: int


class ReceiptCharge(TypedDict):
    funding_source: str
    fee_bps: int
    raw_supplier_nanos: int
    raw_fee_nanos: int
    raw_total_nanos: int
    buyer_debit_nanos: int
    exchange_funding_nanos: int
    supplier_credit_nanos: int
    fee_nanos: int
    cap_held_nanos: int


class ReceiptService(TypedDict):
    ttft_ms: int | None
    total_ms: int
    tps_observed_milli: int | None


class ReceiptAnswerChecks(TypedDict):
    empty_answer: bool
    tool_call_status: str
    structured_output_status: str
    reasoning_dropped: bool


class ReceiptCoreV1(TypedDict):
    job_id: str
    award_id: str
    operation_group_id: str
    settled_at_ms: int
    execution_epoch: int
    exchange_seq: int
    buyer_ref: str
    provider_id: str
    provider_slug: str
    offer_id: str
    metering_profile_id: str
    bid_sig_sha256: str
    request_meta_sha256: str
    match_audit_sha256: str
    effective_max_tokens: int
    model_id: str
    served_model: str
    supply_class: str
    firm_cap_enforced: bool
    terminal_state: str
    charge_source: str
    usage: ReceiptUsage
    split: ReceiptSplit
    charge: ReceiptCharge
    service: ReceiptService
    answer_checks: ReceiptAnswerChecks


class BuyerPrice(TypedDict):
    input_display_nanos: int
    cache_read_display_nanos: int
    cache_write_short_display_nanos: int
    cache_write_long_display_nanos: int
    output_display_nanos: int
    fixed_fee_display_nanos: int
    cap_reduction_nanos: int
    fee_rounding_nanos: int
    total_nanos: int


class ReceiptBuyerV1(TypedDict):
    core_sha256: str
    buyer_account_id: str
    tag: str | None
    buyer_limit_nanos: int
    authorized_nanos: int
    buyer_price: BuyerPrice


class ReceiptProviderV1(TypedDict):
    core_sha256: str
    upstream_offer_id: str | None
    notice_epoch: int
    notice_seq: int
    settlement_mode: str
    sub_provider_slug: str | None
    upstream_fee_bps_included: int


class ReceiptAdjustmentV1(TypedDict):
    adjustment_id: str
    operation_group_id: str
    created_at_ms: int
    original_job_id: str
    original_core_sha256: str
    direction: str
    amount_nanos: int
    reason_code: str
    ticket_ref: str | None


@dataclass(frozen=True)
class VerifiedReceipt:
    core: ReceiptCoreV1
    buyer: ReceiptBuyerV1
    provider: ReceiptProviderV1
    core_sha256: str
    core_raw_bytes: bytes


@dataclass(frozen=True)
class VerifiedAdjustment:
    adjustment: ReceiptAdjustmentV1
    raw_bytes: bytes


_USAGE_FIELDS = (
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
)

_SPLIT_FIELDS = (
    "input_nanos",
    "cache_read_nanos",
    "cache_write_short_nanos",
    "cache_write_long_nanos",
    "output_nanos",
    "fixed_fee_nanos",
)

_BUYER_PRICE_FIELDS = (
    "input_display_nanos",
    "cache_read_display_nanos",
    "cache_write_short_display_nanos",
    "cache_write_long_display_nanos",
    "output_display_nanos",
    "fixed_fee_display_nanos",
    "cap_reduction_nanos",
    "fee_rounding_nanos",
    "total_nanos",
)


def sha256_hex(data: bytes) -> str:
    """Hex SHA-256 of arbitrary bytes."""
    return hashlib.sha256(data).hexdigest()


def _decode_usage(obj: dict[str, Any]) -> ReceiptUsage:
    return ReceiptUsage(**{field: expect_number_field(obj, field, "usage") for field in _USAGE_FIELDS})  # type: ignore[misc]


def _decode_split(obj: dict[str, Any]) -> ReceiptSplit:
    return ReceiptSplit(**{field: expect_number_field(obj, field, "split") for field in _SPLIT_FIELDS})  # type: ignore[misc]


def _decode_charge(obj: dict[str, Any]) -> ReceiptCharge:
    return ReceiptCharge(
        funding_source=expect_string_field(obj, "funding_source", "charge"),
        fee_bps=expect_number_field(obj, "fee_bps", "charge"),
        raw_supplier_nanos=expect_number_field(obj, "raw_supplier_nanos", "charge"),
        raw_fee_nanos=expect_number_field(obj, "raw_fee_nanos", "charge"),
        raw_total_nanos=expect_number_field(obj, "raw_total_nanos", "charge"),
        buyer_debit_nanos=expect_number_field(obj, "buyer_debit_nanos", "charge"),
        exchange_funding_nanos=expect_number_field(obj, "exchange_funding_nanos", "charge"),
        supplier_credit_nanos=expect_number_field(obj, "supplier_credit_nanos", "charge"),
        fee_nanos=expect_number_field(obj, "fee_nanos", "charge"),
        cap_held_nanos=expect_number_field(obj, "cap_held_nanos", "charge"),
    )


def _decode_service(obj: dict[str, Any]) -> ReceiptService:
    return ReceiptService(
        ttft_ms=expect_optional_number_field(obj, "ttft_ms", "service"),
        total_ms=expect_number_field(obj, "total_ms", "service"),
        tps_observed_milli=expect_optional_number_field(obj, "tps_observed_milli", "service"),
    )


def _decode_answer_checks(obj: dict[str, Any]) -> ReceiptAnswerChecks:
    return ReceiptAnswerChecks(
        empty_answer=expect_boolean_field(obj, "empty_answer", "answer_checks"),
        tool_call_status=expect_string_field(obj, "tool_call_status", "answer_checks"),
        structured_output_status=expect_string_field(obj, "structured_output_status", "answer_checks"),
        reasoning_dropped=expect_boolean_field(obj, "reasoning_dropped", "answer_checks"),
    )


def _decode_core(parsed: dict[str, Any]) -> ReceiptCoreV1:
    what = "core_env"
    return ReceiptCoreV1(
        job_id=expect_string_field(parsed, "job_id", what),
        award_id=expect_string_field(parsed, "award_id", what),
        operation_group_id=expect_string_field(parsed, "operation_group_id", what),
        settled_at_ms=expect_number_field(parsed, "settled_at_ms", what),
        execution_epoch=expect_number_field(parsed, "execution_epoch", what),
        exchange_seq=expect_number_field(parsed, "exchange_seq", what),
        buyer_ref=expect_string_field(parsed, "buyer_ref", what),
        provider_id=expect_string_field(parsed, "provider_id", what),
        provider_slug=expect_string_field(parsed, "provider_slug", what),
        offer_id=expect_string_field(parsed, "offer_id", what),
        metering_profile_id=expect_string_field(parsed, "metering_profile_id", what),
        bid_sig_sha256=expect_string_field(parsed, "bid_sig_sha256", what),
        request_meta_sha256=expect_string_field(parsed, "request_meta_sha256", what),
        match_audit_sha256=expect_string_field(parsed, "match_audit_sha256", what),
        effective_max_tokens=expect_number_field(parsed, "effective_max_tokens", what),
        model_id=expect_string_field(parsed, "model_id", what),
        served_model=expect_string_field(parsed, "served_model", what),
        supply_class=expect_string_field(parsed, "supply_class", what),
        firm_cap_enforced=expect_boolean_field(parsed, "firm_cap_enforced", what),
        terminal_state=expect_string_field(parsed, "terminal_state", what),
        charge_source=expect_string_field(parsed, "charge_source", what),
        usage=_decode_usage(expect_object_field(parsed, "usage", what)),
        split=_decode_split(expect_object_field(parsed, "split", what)),
        charge=_decode_charge(expect_object_field(parsed, "charge", what)),
        service=_decode_service(expect_object_field(parsed, "service", what)),
        answer_checks=_decode_answer_checks(expect_object_field(parsed, "answer_checks", what)),
    )


def _decode_buyer(parsed: dict[str, Any]) -> ReceiptBuyerV1:
    what = "buyer_env"
    price_obj = expect_object_field(parsed, "buyer_price", what)
    price = BuyerPrice(**{field: expect_number_field(price_obj, field, "buyer_price") for field in _BUYER_PRICE_FIELDS})  # type: ignore[misc]
    return ReceiptBuyerV1(
        core_sha256=expect_string_field(parsed, "core_sha256", what),
        buyer_account_id=expect_string_field(parsed, "buyer_account_id", what),
        tag=expect_optional_string_field(parsed, "tag", what),
        buyer_limit_nanos=expect_number_field(parsed, "buyer_limit_nanos", what),
        authorized_nanos=expect_number_field(parsed, "authorized_nanos", what),
        buyer_price=price,
    )


def _decode_provider(parsed: dict[str, Any]) -> ReceiptProviderV1:
    what = "provider_env"
    return ReceiptProviderV1(
        core_sha256=expect_string_field(parsed, "core_sha256", what),
        upstream_offer_id=expect_optional_string_field(parsed, "upstream_offer_id", what),
        notice_epoch=expect_number_field(parsed, "notice_epoch", what),
        notice_seq=expect_number_field(parsed, "notice_seq", what),
        settlement_mode=expect_string_field(parsed, "settlement_mode", what),
        sub_provider_slug=expect_optional_string_field(parsed, "sub_provider_slug", what),
        upstream_fee_bps_included=expect_number_field(parsed, "upstream_fee_bps_included", what),
    )


def _decode_adjustment(parsed: dict[str, Any]) -> ReceiptAdjustmentV1:
    what = "adjustment"
    return ReceiptAdjustmentV1(
        adjustment_id=expect_string_field(parsed, "adjustment_id", what),
        operation_group_id=expect_string_field(parsed, "operation_group_id", what),
        created_at_ms=expect_number_field(parsed, "created_at_ms", what),
        original_job_id=expect_string_field(parsed, "original_job_id", what),
        original_core_sha256=expect_string_field(parsed, "original_core_sha256", what),
        direction=expect_string_field(parsed, "direction", what),
        amount_nanos=expect_number_field(parsed, "amount_nanos", what),
        reason_code=expect_string_field(parsed, "reason_code", what),
        ticket_ref=expect_optional_string_field(parsed, "ticket_ref", what),
    )


def verify_receipt_bundle(
    ring: KeyRing, bundle: Mapping[str, Any], ref_time_ms: int | None = None
) -> VerifiedReceipt:
    """Verify a receipt bundle against ``ring`` at ``ref_time_ms``.

    Enforces every rule in ``spec/receipt-verification.md`` section 5:
    1. ``buyer.core_sha256 == hex(SHA256(core_raw_jcs_bytes))``
    2. ``provider.core_sha256 == hex(SHA256(core_raw_jcs_bytes))``
    3. split sum equals ``core.charge.raw_supplier_nanos``
    4. buyer display sum plus rounding equals ``total_nanos`` and matches
       ``core.charge.buyer_debit_nanos``
    5. ``total_nanos <= buyer.authorized_nanos``
    6. role isolation (no buyer fields in core, no upstream fields in buyer)
    """
    if not isinstance(bundle, Mapping):
        raise MalibuError("invalid_payload", "receipt bundle must be an object")
    if bundle.get("provider_env") is None:
        raise MalibuError("missing_provider_envelope", "receipt bundle is missing provider_env")

    ref = _now_ms() if ref_time_ms is None else ref_time_ms
    core_env: VerifiedEnvelope = verify_detached_envelope(ring, bundle["core_env"], CORE_SCHEMA, ref)
    buyer_env: VerifiedEnvelope = verify_detached_envelope(ring, bundle["buyer_env"], BUYER_SCHEMA, ref)
    provider_env: VerifiedEnvelope = verify_detached_envelope(
        ring, bundle["provider_env"], PROVIDER_SCHEMA, ref
    )

    # Role isolation is checked on the raw signed JSON objects, before typed decoding.
    for field in ("buyer_account_id", "tag"):
        if field in core_env.parsed:
            raise MalibuError("role_isolation", f"core payload must not contain `{field}`")
    for field in ("upstream_offer_id", "sub_provider_slug", "upstream_fee_bps_included"):
        if field in buyer_env.parsed:
            raise MalibuError("role_isolation", f"buyer payload must not contain `{field}`")

    core = _decode_core(core_env.parsed)
    buyer = _decode_buyer(buyer_env.parsed)
    provider = _decode_provider(provider_env.parsed)

    core_sha256 = sha256_hex(core_env.raw_bytes)
    if buyer["core_sha256"] != core_sha256:
        raise MalibuError(
            "core_sha256_mismatch",
            f"buyer.core_sha256 {buyer['core_sha256']} != sha256(core) {core_sha256}",
        )
    if provider["core_sha256"] != core_sha256:
        raise MalibuError(
            "core_sha256_mismatch",
            f"provider.core_sha256 {provider['core_sha256']} != sha256(core) {core_sha256}",
        )

    split = core["split"]
    split_sum = (
        split["input_nanos"]
        + split["cache_read_nanos"]
        + split["cache_write_short_nanos"]
        + split["cache_write_long_nanos"]
        + split["output_nanos"]
        + split["fixed_fee_nanos"]
    )
    charge = core["charge"]
    if split_sum != charge["raw_supplier_nanos"]:
        raise MalibuError(
            "arithmetic_check",
            f"split sum {split_sum} != charge.raw_supplier_nanos {charge['raw_supplier_nanos']}",
        )

    price = buyer["buyer_price"]
    display_base = (
        price["input_display_nanos"]
        + price["cache_read_display_nanos"]
        + price["cache_write_short_display_nanos"]
        + price["cache_write_long_display_nanos"]
        + price["output_display_nanos"]
        + price["fixed_fee_display_nanos"]
    )
    display_total = display_base + price["fee_rounding_nanos"]
    if display_total != price["total_nanos"]:
        raise MalibuError(
            "arithmetic_check",
            f"display sum + fee_rounding_nanos {display_total} != buyer_price.total_nanos {price['total_nanos']}",
        )
    if price["total_nanos"] != charge["buyer_debit_nanos"]:
        raise MalibuError(
            "arithmetic_check",
            f"buyer_price.total_nanos {price['total_nanos']} != charge.buyer_debit_nanos {charge['buyer_debit_nanos']}",
        )
    if price["total_nanos"] > buyer["authorized_nanos"]:
        raise MalibuError(
            "arithmetic_check",
            f"buyer_price.total_nanos {price['total_nanos']} > buyer.authorized_nanos {buyer['authorized_nanos']}",
        )

    return VerifiedReceipt(
        core=core,
        buyer=buyer,
        provider=provider,
        core_sha256=core_sha256,
        core_raw_bytes=core_env.raw_bytes,
    )


def verify_adjustment(
    ring: KeyRing, envelope: Any, ref_time_ms: int | None = None
) -> VerifiedAdjustment:
    """Verify a single adjustment envelope against ``ring`` at ``ref_time_ms``."""
    verified = verify_detached_envelope(ring, envelope, ADJUSTMENT_SCHEMA, ref_time_ms)
    adjustment = _decode_adjustment(verified.parsed)
    return VerifiedAdjustment(adjustment=adjustment, raw_bytes=verified.raw_bytes)


def verify_adjustments(
    ring: KeyRing, envelopes: list[Any] | tuple[Any, ...], ref_time_ms: int | None = None
) -> list[VerifiedAdjustment]:
    """Verify adjustment envelopes, rejecting duplicate ``adjustment_id`` values."""
    seen: set[str] = set()
    result: list[VerifiedAdjustment] = []
    for envelope in envelopes:
        verified = verify_adjustment(ring, envelope, ref_time_ms)
        adjustment_id = verified.adjustment["adjustment_id"]
        if adjustment_id in seen:
            raise MalibuError("invalid_payload", f"duplicate adjustment_id {adjustment_id}")
        seen.add(adjustment_id)
        result.append(verified)
    return result


__all__ = [
    "ADJUSTMENT_SCHEMA",
    "BUYER_SCHEMA",
    "CORE_SCHEMA",
    "PROVIDER_SCHEMA",
    "BuyerPrice",
    "ReceiptAdjustmentV1",
    "ReceiptAnswerChecks",
    "ReceiptBuyerV1",
    "ReceiptCharge",
    "ReceiptCoreV1",
    "ReceiptProviderV1",
    "ReceiptService",
    "ReceiptSplit",
    "ReceiptUsage",
    "VerifiedAdjustment",
    "VerifiedReceipt",
    "sha256_hex",
    "verify_adjustment",
    "verify_adjustments",
    "verify_receipt_bundle",
]
