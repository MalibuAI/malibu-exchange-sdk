"""Public verification keys and key-validity windows."""

from __future__ import annotations

import json
import time
from dataclasses import dataclass
from typing import Any, Iterable, Literal, Mapping

from cryptography.exceptions import InvalidKey
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from .base64url import decode_strict
from .errors import MalibuError
from .values import (
    expect_number_field,
    expect_optional_number_field,
    expect_optional_string_field,
    expect_string_field,
)

KeyPurpose = Literal["receipt", "bid"]


def _now_ms() -> int:
    return int(time.time() * 1000)


@dataclass
class PublicKeyEntry:
    """One entry of ``/v1/exchange/.well-known/keys.json`` (OpenAPI ``PublicKeyEntry``)."""

    kid: str
    purpose: str
    pubkey_b64: str
    not_before_ms: int | None = None
    not_after_ms: int | None = None
    revoked_at_ms: int | None = None
    compromised_at_ms: int | None = None
    status: str | None = None

    @classmethod
    def from_dict(cls, raw: Any, index: int = 0) -> "PublicKeyEntry":
        what = f"keys[{index}]"
        if not isinstance(raw, dict):
            raise MalibuError("json", f"{what} must be an object")
        return cls(
            kid=expect_string_field(raw, "kid", what),
            purpose=expect_string_field(raw, "purpose", what),
            pubkey_b64=expect_string_field(raw, "pubkey_b64", what),
            not_before_ms=expect_optional_number_field(raw, "not_before_ms", what),
            not_after_ms=expect_optional_number_field(raw, "not_after_ms", what),
            revoked_at_ms=expect_optional_number_field(raw, "revoked_at_ms", what),
            compromised_at_ms=expect_optional_number_field(raw, "compromised_at_ms", what),
            status=expect_optional_string_field(raw, "status", what),
        )


def _normalize_entry(entry: PublicKeyEntry | Mapping[str, Any], index: int) -> PublicKeyEntry:
    if isinstance(entry, PublicKeyEntry):
        return entry
    return PublicKeyEntry.from_dict(entry, index)


def _purpose_allows(entry_purpose: str, requested: KeyPurpose) -> bool:
    return (
        entry_purpose == "both"
        or (entry_purpose == "receipt" and requested == "receipt")
        or (entry_purpose == "bid" and requested == "bid")
    )


def check_key_validity(entry: PublicKeyEntry, ref_time_ms: int) -> None:
    """Check the key validity window against ``ref_time_ms`` (spec section 4)."""
    if entry.status == "compromised" or entry.compromised_at_ms is not None:
        raise MalibuError("key_not_usable", f"key {entry.kid} is compromised")
    if entry.not_before_ms is not None and ref_time_ms < entry.not_before_ms:
        raise MalibuError(
            "key_not_usable",
            f"key {entry.kid} is not valid before {entry.not_before_ms} ms "
            f"(reference time {ref_time_ms} ms)",
        )
    if entry.not_after_ms is not None and ref_time_ms > entry.not_after_ms:
        raise MalibuError(
            "key_not_usable",
            f"key {entry.kid} expired at {entry.not_after_ms} ms "
            f"(reference time {ref_time_ms} ms)",
        )
    if entry.revoked_at_ms is not None and ref_time_ms >= entry.revoked_at_ms:
        raise MalibuError(
            "key_not_usable",
            f"key {entry.kid} was revoked at {entry.revoked_at_ms} ms "
            f"(reference time {ref_time_ms} ms)",
        )


def parse_raw_ed25519_public_key(kid: str, pubkey_b64: str) -> Ed25519PublicKey:
    """Strictly decode a raw 32-byte Ed25519 public key."""
    raw = decode_strict(pubkey_b64)
    if len(raw) != 32:
        raise MalibuError("invalid_key", f"key {kid} must be 32 bytes, got {len(raw)}")
    try:
        return Ed25519PublicKey.from_public_bytes(raw)
    except (ValueError, InvalidKey) as exc:
        raise MalibuError("invalid_key", f"invalid public key {kid}: {exc}") from exc


class KeyRing:
    """A set of public keys looked up by ``kid``."""

    def __init__(self, entries: Iterable[PublicKeyEntry | Mapping[str, Any]]) -> None:
        self._entries: list[PublicKeyEntry] = [
            _normalize_entry(entry, index) for index, entry in enumerate(entries)
        ]

    @classmethod
    def from_json(cls, source: str | Any) -> "KeyRing":
        """Parse a key ring from ``{"keys":[...]}`` or a bare array."""
        if isinstance(source, str):
            try:
                value = json.loads(source)
            except json.JSONDecodeError as exc:
                raise MalibuError("json", f"invalid key document JSON: {exc}") from exc
        else:
            value = source
        if isinstance(value, list):
            entries = value
        elif isinstance(value, dict) and isinstance(value.get("keys"), list):
            entries = value["keys"]
        else:
            raise MalibuError("json", 'expected a {"keys": [...]} object or a bare array')
        return cls(entries)

    @classmethod
    def from_raw(cls, kid: str, pubkey_b64: str, purpose: str = "both") -> "KeyRing":
        """Build a key ring with one raw Ed25519 key usable at any time."""
        return cls(
            [
                PublicKeyEntry(
                    kid=kid,
                    purpose=purpose,
                    pubkey_b64=pubkey_b64,
                    not_before_ms=0,
                    not_after_ms=None,
                    revoked_at_ms=None,
                    compromised_at_ms=None,
                    status="active",
                )
            ]
        )

    @property
    def entries(self) -> tuple[PublicKeyEntry, ...]:
        return tuple(self._entries)

    def get(self, kid: str) -> PublicKeyEntry | None:
        for entry in self._entries:
            if entry.kid == kid:
                return entry
        return None

    def verifying_key_for(
        self, kid: str, purpose: KeyPurpose, ref_time_ms: int | None = None
    ) -> Ed25519PublicKey:
        """Resolve a verifying key for ``kid``, checking purpose and validity window."""
        if ref_time_ms is None:
            ref_time_ms = _now_ms()
        entry = self.get(kid)
        if entry is None:
            raise MalibuError("unknown_key", f"unknown key id: {kid}")
        if not _purpose_allows(entry.purpose, purpose):
            raise MalibuError(
                "key_not_usable",
                f'key {entry.kid} purpose "{entry.purpose}" does not allow "{purpose}"',
            )
        check_key_validity(entry, ref_time_ms)
        return parse_raw_ed25519_public_key(entry.kid, entry.pubkey_b64)


__all__ = [
    "KeyPurpose",
    "KeyRing",
    "PublicKeyEntry",
    "check_key_validity",
    "parse_raw_ed25519_public_key",
]
