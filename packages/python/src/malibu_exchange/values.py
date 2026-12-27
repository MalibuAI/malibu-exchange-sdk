"""Runtime validators for decoded signed payloads."""

from __future__ import annotations

from typing import Any

from .errors import MalibuError
from .jcs import MAX_SAFE_INTEGER


def expect_object(value: Any, what: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise MalibuError("invalid_payload", f"{what} must be a JSON object")
    return value


def expect_array(value: Any, what: str) -> list[Any]:
    if not isinstance(value, list):
        raise MalibuError("invalid_payload", f"{what} must be an array")
    return value


def expect_string_field(obj: dict[str, Any], key: str, what: str) -> str:
    value = obj.get(key)
    if not isinstance(value, str):
        raise MalibuError("invalid_payload", f"{what}.{key} must be a string")
    return value


def expect_number_field(obj: dict[str, Any], key: str, what: str) -> int:
    value = obj.get(key)
    if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > MAX_SAFE_INTEGER:
        raise MalibuError("invalid_payload", f"{what}.{key} must be a non-negative safe integer")
    return value


def expect_boolean_field(obj: dict[str, Any], key: str, what: str) -> bool:
    value = obj.get(key)
    if not isinstance(value, bool):
        raise MalibuError("invalid_payload", f"{what}.{key} must be a boolean")
    return value


def expect_optional_string_field(obj: dict[str, Any], key: str, what: str) -> str | None:
    value = obj.get(key)
    if value is not None and not isinstance(value, str):
        raise MalibuError("invalid_payload", f"{what}.{key} must be a string or null")
    return value


def expect_optional_number_field(obj: dict[str, Any], key: str, what: str) -> int | None:
    value = obj.get(key)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0 or value > MAX_SAFE_INTEGER:
        raise MalibuError("invalid_payload", f"{what}.{key} must be a non-negative safe integer or null")
    return value


def expect_object_field(obj: dict[str, Any], key: str, what: str) -> dict[str, Any]:
    return expect_object(obj.get(key), f"{what}.{key}")


__all__ = [
    "expect_array",
    "expect_boolean_field",
    "expect_number_field",
    "expect_object",
    "expect_object_field",
    "expect_optional_number_field",
    "expect_optional_string_field",
    "expect_string_field",
]
