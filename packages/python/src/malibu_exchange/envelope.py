"""Detached Ed25519 envelope verification."""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Mapping

from cryptography.exceptions import InvalidSignature

from .base64url import decode_strict
from .errors import MalibuError
from .jcs import parse_canonical_object
from .keys import KeyRing


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass(frozen=True)
class DetachedEnvelope:
    """A detached Ed25519-signed JSON envelope (OpenAPI ``DetachedEnvelope``)."""

    schema: str
    kid: str
    raw_jcs_b64: str
    sig_b64: str


@dataclass(frozen=True)
class VerifiedEnvelope:
    """Result of a verified detached envelope."""

    raw_bytes: bytes
    parsed: dict[str, Any]


def normalize_envelope(raw: Any) -> DetachedEnvelope:
    if isinstance(raw, DetachedEnvelope):
        return raw
    if not isinstance(raw, Mapping):
        raise MalibuError("invalid_envelope", "envelope must be an object")
    fields = [raw.get(key) for key in ("schema", "kid", "raw_jcs_b64", "sig_b64")]
    if not all(isinstance(field, str) for field in fields):
        raise MalibuError(
            "invalid_envelope",
            "envelope must have string schema, kid, raw_jcs_b64 and sig_b64",
        )
    return DetachedEnvelope(
        schema=raw["schema"],
        kid=raw["kid"],
        raw_jcs_b64=raw["raw_jcs_b64"],
        sig_b64=raw["sig_b64"],
    )


def verify_detached_envelope(
    ring: KeyRing,
    envelope: DetachedEnvelope | Mapping[str, Any],
    expected_schema: str,
    ref_time_ms: int | None = None,
) -> VerifiedEnvelope:
    """Verify a detached envelope against ``ring`` at ``ref_time_ms``.

    Order of checks (spec sections 2 and 3):
    1. ``schema`` equals ``expected_schema``
    2. strict unpadded base64url decoding of payload and signature
    3. Ed25519 signature over ``schema + "\\n" || raw_jcs_bytes``, checked
       before parsing the JSON
    4. strict UTF-8, JSON object root, no ``exchange_sig``, safe numbers and a
       byte-for-byte canonical JCS roundtrip
    """
    env = normalize_envelope(envelope)
    if env.schema != expected_schema:
        raise MalibuError(
            "schema_mismatch",
            f"schema mismatch: expected {expected_schema}, got {env.schema}",
        )
    if not env.kid:
        raise MalibuError("invalid_envelope", "empty kid")

    raw_bytes = decode_strict(env.raw_jcs_b64)
    sig_bytes = decode_strict(env.sig_b64)
    if len(sig_bytes) != 64:
        raise MalibuError("invalid_envelope", f"signature must be 64 bytes, got {len(sig_bytes)}")

    ref = _now_ms() if ref_time_ms is None else ref_time_ms
    verifying_key = ring.verifying_key_for(env.kid, "receipt", ref)
    message = f"{env.schema}\n".encode("utf-8") + raw_bytes
    try:
        verifying_key.verify(sig_bytes, message)
    except InvalidSignature as exc:
        raise MalibuError(
            "bad_signature",
            f"signature verification failed for {env.schema} with {env.kid}",
        ) from exc
    except ValueError as exc:
        raise MalibuError("invalid_key", f"invalid public key {env.kid}: {exc}") from exc

    parsed = parse_canonical_object(raw_bytes)
    return VerifiedEnvelope(raw_bytes=raw_bytes, parsed=parsed)


__all__ = ["DetachedEnvelope", "VerifiedEnvelope", "normalize_envelope", "verify_detached_envelope"]
