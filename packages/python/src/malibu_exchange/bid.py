"""Embedded Ed25519 verification for provider bids (``ce-bid/v1``)."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from typing import Any, TypedDict

from cryptography.exceptions import InvalidSignature

from .base64url import decode_strict
from .errors import MalibuError
from .jcs import canonicalize_jcs
from .keys import KeyRing
from .values import (
    expect_array,
    expect_boolean_field,
    expect_number_field,
    expect_object,
    expect_object_field,
    expect_string_field,
)

BID_SCHEMA = "ce-bid/v1"


def _now_ms() -> int:
    return int(time.time() * 1000)


class Pricing(TypedDict):
    input_micro_usd_per_mtok: int
    cache_read_micro_usd_per_mtok: int
    cache_write_short_micro_usd_per_mtok: int
    cache_write_long_micro_usd_per_mtok: int
    output_micro_usd_per_mtok: int
    fixed_fee_nanos: int
    upstream_fee_bps_included: int


class MediaTokenCost(TypedDict):
    image_max_tokens_per_item: int


class LengthBand(TypedDict):
    min_prompt_tokens: int
    max_prompt_tokens: int
    max_output_tokens: int


class ServiceClass(TypedDict, total=False):
    ttft_ms: int
    completion_ms: int
    tps_target: int


class Capacity(TypedDict):
    max_concurrent_streams: int
    max_tps: int


class PromoTerms(TypedDict):
    sponsor: str
    promo_id: str
    shared_quota_pool_id: str
    total_requests_remaining: int
    per_buyer_daily_requests: int
    quota_reset_at_ms: int


class BidV1(TypedDict):
    """Unsigned body of a ``ce-bid/v1`` bid (OpenAPI ``BidV1`` without ``signing``)."""

    schema: str
    provider_id: str
    offer_id: str
    model_id: str
    served_model: str
    metering_profile_id: str
    supply_class: str
    publisher_mode: str
    session_nonce: str
    seq_epoch: int
    revision: int
    issued_at_ms: int
    valid_for_ms: int
    pricing: Pricing
    media_token_cost: MediaTokenCost
    length_band: LengthBand
    supported_features: list[str]
    reasoning_efforts: list[str]
    precision: str
    region: str
    data_collection: str
    firm_cap_enforced: bool
    service_class: ServiceClass
    capacity: Capacity
    promo: PromoTerms | None


class BidSigning(TypedDict):
    kid: str
    sig_b64: str


@dataclass(frozen=True)
class VerifiedBid:
    bid: BidV1
    signing: BidSigning
    canonical_bytes: bytes


def _decode_bid(unsigned: dict[str, Any]) -> BidV1:
    what = "bid"
    schema = expect_string_field(unsigned, "schema", what)
    if schema != BID_SCHEMA:
        raise MalibuError("schema_mismatch", f"schema mismatch: expected {BID_SCHEMA}, got {schema}")

    pricing_obj = expect_object_field(unsigned, "pricing", what)
    pricing = Pricing(
        input_micro_usd_per_mtok=expect_number_field(pricing_obj, "input_micro_usd_per_mtok", "bid.pricing"),
        cache_read_micro_usd_per_mtok=expect_number_field(pricing_obj, "cache_read_micro_usd_per_mtok", "bid.pricing"),
        cache_write_short_micro_usd_per_mtok=expect_number_field(
            pricing_obj, "cache_write_short_micro_usd_per_mtok", "bid.pricing"
        ),
        cache_write_long_micro_usd_per_mtok=expect_number_field(
            pricing_obj, "cache_write_long_micro_usd_per_mtok", "bid.pricing"
        ),
        output_micro_usd_per_mtok=expect_number_field(pricing_obj, "output_micro_usd_per_mtok", "bid.pricing"),
        fixed_fee_nanos=expect_number_field(pricing_obj, "fixed_fee_nanos", "bid.pricing"),
        upstream_fee_bps_included=expect_number_field(pricing_obj, "upstream_fee_bps_included", "bid.pricing"),
    )

    media_obj = expect_object_field(unsigned, "media_token_cost", what)
    media = MediaTokenCost(
        image_max_tokens_per_item=expect_number_field(media_obj, "image_max_tokens_per_item", "bid.media_token_cost")
    )

    band_obj = expect_object_field(unsigned, "length_band", what)
    length_band = LengthBand(
        min_prompt_tokens=expect_number_field(band_obj, "min_prompt_tokens", "bid.length_band"),
        max_prompt_tokens=expect_number_field(band_obj, "max_prompt_tokens", "bid.length_band"),
        max_output_tokens=expect_number_field(band_obj, "max_output_tokens", "bid.length_band"),
    )

    service_obj = expect_object_field(unsigned, "service_class", what)
    service_class: ServiceClass = dict(service_obj)  # type: ignore[assignment]
    service_class["ttft_ms"] = expect_number_field(service_obj, "ttft_ms", "bid.service_class")
    service_class["completion_ms"] = expect_number_field(service_obj, "completion_ms", "bid.service_class")
    service_class["tps_target"] = expect_number_field(service_obj, "tps_target", "bid.service_class")

    capacity_obj = expect_object_field(unsigned, "capacity", what)
    capacity = Capacity(
        max_concurrent_streams=expect_number_field(capacity_obj, "max_concurrent_streams", "bid.capacity"),
        max_tps=expect_number_field(capacity_obj, "max_tps", "bid.capacity"),
    )

    supported_features = _expect_string_list(
        expect_array(unsigned.get("supported_features"), "bid.supported_features"),
        "bid.supported_features",
    )
    reasoning_efforts = _expect_string_list(
        expect_array(unsigned.get("reasoning_efforts"), "bid.reasoning_efforts"),
        "bid.reasoning_efforts",
    )

    promo_raw = unsigned.get("promo")
    promo: PromoTerms | None
    if promo_raw is None:
        promo = None
    else:
        promo_obj = expect_object(promo_raw, "bid.promo")
        promo = PromoTerms(
            sponsor=expect_string_field(promo_obj, "sponsor", "bid.promo"),
            promo_id=expect_string_field(promo_obj, "promo_id", "bid.promo"),
            shared_quota_pool_id=expect_string_field(promo_obj, "shared_quota_pool_id", "bid.promo"),
            total_requests_remaining=expect_number_field(promo_obj, "total_requests_remaining", "bid.promo"),
            per_buyer_daily_requests=expect_number_field(promo_obj, "per_buyer_daily_requests", "bid.promo"),
            quota_reset_at_ms=expect_number_field(promo_obj, "quota_reset_at_ms", "bid.promo"),
        )

    return BidV1(
        schema=schema,
        provider_id=expect_string_field(unsigned, "provider_id", what),
        offer_id=expect_string_field(unsigned, "offer_id", what),
        model_id=expect_string_field(unsigned, "model_id", what),
        served_model=expect_string_field(unsigned, "served_model", what),
        metering_profile_id=expect_string_field(unsigned, "metering_profile_id", what),
        supply_class=expect_string_field(unsigned, "supply_class", what),
        publisher_mode=expect_string_field(unsigned, "publisher_mode", what),
        session_nonce=expect_string_field(unsigned, "session_nonce", what),
        seq_epoch=expect_number_field(unsigned, "seq_epoch", what),
        revision=expect_number_field(unsigned, "revision", what),
        issued_at_ms=expect_number_field(unsigned, "issued_at_ms", what),
        valid_for_ms=expect_number_field(unsigned, "valid_for_ms", what),
        pricing=pricing,
        media_token_cost=media,
        length_band=length_band,
        supported_features=supported_features,
        reasoning_efforts=reasoning_efforts,
        precision=expect_string_field(unsigned, "precision", what),
        region=expect_string_field(unsigned, "region", what),
        data_collection=expect_string_field(unsigned, "data_collection", what),
        firm_cap_enforced=expect_boolean_field(unsigned, "firm_cap_enforced", what),
        service_class=service_class,
        capacity=capacity,
        promo=promo,
    )


def _expect_string_list(values: list[Any], what: str) -> list[str]:
    result: list[str] = []
    for index, item in enumerate(values):
        if not isinstance(item, str):
            raise MalibuError("invalid_payload", f"{what}[{index}] must be a string")
        result.append(item)
    return result


def verify_signed_bid(
    ring: KeyRing, signed_bid: Any, ref_time_ms: int | None = None
) -> VerifiedBid:
    """Verify an embedded ``ce-bid/v1`` bid against ``ring`` at ``ref_time_ms``.

    The ``signing`` field is removed, the remaining object is serialized with
    canonical JCS, and the signature is checked over
    ``"ce-bid/v1\\n" || canonical_jcs_bytes`` with the provider key named by
    ``signing.kid``.
    """
    obj = expect_object(signed_bid, "signed bid")
    signing_raw = obj.get("signing")
    if not isinstance(signing_raw, dict):
        raise MalibuError("invalid_bid", "missing or invalid signing field")
    kid = signing_raw.get("kid")
    sig_b64 = signing_raw.get("sig_b64")
    if not isinstance(kid, str) or not kid:
        raise MalibuError("invalid_bid", "empty signing.kid")
    if not isinstance(sig_b64, str):
        raise MalibuError("invalid_bid", "signing.sig_b64 must be a string")
    signing = BidSigning(kid=kid, sig_b64=sig_b64)

    if "exchange_sig" in obj:
        raise MalibuError(
            "forbidden_exchange_sig",
            "exchange_sig is forbidden inside the signed payload",
        )

    unsigned = {key: value for key, value in obj.items() if key != "signing"}
    schema = unsigned.get("schema")
    if schema != BID_SCHEMA:
        actual = schema if isinstance(schema, str) else type(schema).__name__
        raise MalibuError("schema_mismatch", f"schema mismatch: expected {BID_SCHEMA}, got {actual}")

    canonical_bytes = canonicalize_jcs(unsigned).encode("utf-8")
    sig_bytes = decode_strict(signing["sig_b64"])
    if len(sig_bytes) != 64:
        raise MalibuError("invalid_bid", f"signature must be 64 bytes, got {len(sig_bytes)}")

    ref = _now_ms() if ref_time_ms is None else ref_time_ms
    verifying_key = ring.verifying_key_for(signing["kid"], "bid", ref)
    message = f"{BID_SCHEMA}\n".encode("utf-8") + canonical_bytes
    try:
        verifying_key.verify(sig_bytes, message)
    except InvalidSignature as exc:
        raise MalibuError(
            "bad_signature",
            f"signature verification failed for {BID_SCHEMA} with {signing['kid']}",
        ) from exc
    except ValueError as exc:
        raise MalibuError("invalid_key", f"invalid public key {signing['kid']}: {exc}") from exc

    bid = _decode_bid(unsigned)
    return VerifiedBid(bid=bid, signing=signing, canonical_bytes=canonical_bytes)


def verify_signed_bid_str(
    ring: KeyRing, raw_json: str, ref_time_ms: int | None = None
) -> VerifiedBid:
    """Parse a JSON string and verify the embedded ``ce-bid/v1`` bid."""
    try:
        parsed = json.loads(raw_json)
    except json.JSONDecodeError as exc:
        raise MalibuError("json", f"invalid JSON: {exc}") from exc
    return verify_signed_bid(ring, parsed, ref_time_ms)


__all__ = [
    "BID_SCHEMA",
    "BidSigning",
    "BidV1",
    "Capacity",
    "LengthBand",
    "MediaTokenCost",
    "Pricing",
    "PromoTerms",
    "ServiceClass",
    "VerifiedBid",
    "verify_signed_bid",
    "verify_signed_bid_str",
]
