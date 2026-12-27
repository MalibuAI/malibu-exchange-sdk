"""Canonical JSON (JCS) serialization and validation for signed payloads."""

from __future__ import annotations

import json
from typing import Any

from .errors import MalibuError

MAX_SAFE_INTEGER = 9_007_199_254_740_991


def is_plain_object(value: Any) -> bool:
    """True for dict instances (JSON objects)."""
    return isinstance(value, dict)


def _assert_no_surrogates(value: str) -> None:
    for char in value:
        code = ord(char)
        if 0xD800 <= code <= 0xDFFF:
            raise MalibuError("json", "unpaired UTF-16 surrogate in string")


def _escape_string(value: str) -> str:
    _assert_no_surrogates(value)
    out = ['"']
    for char in value:
        code = ord(char)
        if char == '"':
            out.append('\\"')
        elif char == "\\":
            out.append("\\\\")
        elif char == "\b":
            out.append("\\b")
        elif char == "\t":
            out.append("\\t")
        elif char == "\n":
            out.append("\\n")
        elif char == "\f":
            out.append("\\f")
        elif char == "\r":
            out.append("\\r")
        elif code < 0x20:
            out.append(f"\\u{code:04x}")
        else:
            out.append(char)
    out.append('"')
    return "".join(out)


def canonicalize_jcs(value: Any) -> str:
    """Serialize a JSON value as canonical JCS.

    Keys are sorted by UTF-16 code unit order, only safe non-negative integers
    are allowed as numbers, and strings must not contain lone surrogates.
    """
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        if value < 0 or value > MAX_SAFE_INTEGER:
            raise MalibuError("unsafe_number", f"unsafe number in signed payload: {value}")
        return str(value)
    if isinstance(value, float):
        raise MalibuError("unsafe_number", f"unsafe number in signed payload: {value}")
    if isinstance(value, str):
        return _escape_string(value)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonicalize_jcs(item) for item in value) + "]"
    if isinstance(value, dict):
        keys = list(value.keys())
        for key in keys:
            if not isinstance(key, str):
                raise MalibuError("json", "object keys must be strings")
            _assert_no_surrogates(key)
        keys.sort(key=lambda key: key.encode("utf-16-be"))
        members = [f"{_escape_string(key)}:{canonicalize_jcs(value[key])}" for key in keys]
        return "{" + ",".join(members) + "}"
    raise MalibuError("json", f"unsupported value type in signed payload: {type(value).__name__}")


def _diff_summary(raw: bytes, canonical: bytes) -> str:
    limit = min(len(raw), len(canonical))
    for index in range(limit):
        if raw[index] != canonical[index]:
            return (
                f"bytes differ at offset {index} "
                f"(signed {len(raw)} bytes, canonical {len(canonical)} bytes)"
            )
    return f"length mismatch (signed {len(raw)} bytes, canonical {len(canonical)} bytes)"


def _reject_constant(name: str) -> Any:
    raise ValueError(f"invalid JSON constant {name}")


def parse_canonical_object(raw: bytes) -> dict[str, Any]:
    """Parse signed bytes as a canonical JCS JSON object.

    Rejects invalid UTF-8, non-object roots, root ``exchange_sig``, non-safe
    numbers, lone surrogates, and bytes that do not re-serialize canonically.
    """
    try:
        text = raw.decode("utf-8", errors="strict")
    except UnicodeDecodeError as exc:
        raise MalibuError("utf8", "signed payload is not valid UTF-8") from exc

    try:
        parsed = json.loads(text, parse_constant=_reject_constant)
    except (json.JSONDecodeError, ValueError) as exc:
        raise MalibuError("json", f"invalid JSON: {exc}") from exc

    if not isinstance(parsed, dict):
        raise MalibuError("not_object", "signed payload must be a JSON object")
    if "exchange_sig" in parsed:
        raise MalibuError(
            "forbidden_exchange_sig",
            "exchange_sig is forbidden inside the signed payload",
        )

    canonical = canonicalize_jcs(parsed).encode("utf-8")
    if canonical != raw:
        raise MalibuError(
            "non_canonical_jcs",
            f"signed payload is not canonical JCS: {_diff_summary(raw, canonical)}",
        )
    return parsed


__all__ = ["MAX_SAFE_INTEGER", "canonicalize_jcs", "is_plain_object", "parse_canonical_object"]
