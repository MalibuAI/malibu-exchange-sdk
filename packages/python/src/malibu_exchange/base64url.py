"""Strict unpadded base64url (RFC 4648 section 5) encoding and decoding."""

from __future__ import annotations

from .errors import MalibuError

_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
_VALUES = {char: index for index, char in enumerate(_ALPHABET)}


def decode_strict(value: str) -> bytes:
    """Decode an unpadded base64url string strictly.

    Rejects padding (``=``), characters outside ``[A-Za-z0-9_-]``, inputs where
    ``len % 4 == 1``, and non-canonical trailing bits.
    """
    if not isinstance(value, str):
        raise MalibuError("base64url", "input must be a string")
    if "=" in value:
        raise MalibuError("base64url", "padding is not allowed")
    if len(value) % 4 == 1:
        raise MalibuError("base64url", f"invalid length {len(value)} (len % 4 == 1)")

    out = bytearray()
    accumulator = 0
    bits = 0
    for char in value:
        sextet = _VALUES.get(char)
        if sextet is None:
            raise MalibuError("base64url", f"invalid character {char!r} in input")
        accumulator = (accumulator << 6) | sextet
        bits += 6
        if bits >= 8:
            bits -= 8
            out.append((accumulator >> bits) & 0xFF)
            accumulator &= (1 << bits) - 1 if bits else 0

    if bits > 0 and accumulator != 0:
        raise MalibuError("base64url", "non-canonical trailing bits")

    decoded = bytes(out)
    # Defense in depth: the decoder above is already canonical, but keep the
    # roundtrip guarantee explicit.
    if encode_unpadded(decoded) != value:
        raise MalibuError("base64url", "non-canonical trailing bits")
    return decoded


def encode_unpadded(data: bytes) -> str:
    """Encode bytes as unpadded base64url."""
    buffer = bytes(data)
    out = []
    full = len(buffer) - (len(buffer) % 3)
    for i in range(0, full, 3):
        a, b, c = buffer[i], buffer[i + 1], buffer[i + 2]
        out.append(_ALPHABET[a >> 2])
        out.append(_ALPHABET[((a & 0x03) << 4) | (b >> 4)])
        out.append(_ALPHABET[((b & 0x0F) << 2) | (c >> 6)])
        out.append(_ALPHABET[c & 0x3F])
    remaining = len(buffer) - full
    if remaining == 1:
        a = buffer[full]
        out.append(_ALPHABET[a >> 2])
        out.append(_ALPHABET[(a & 0x03) << 4])
    elif remaining == 2:
        a, b = buffer[full], buffer[full + 1]
        out.append(_ALPHABET[a >> 2])
        out.append(_ALPHABET[((a & 0x03) << 4) | (b >> 4)])
        out.append(_ALPHABET[(b & 0x0F) << 2])
    return "".join(out)


__all__ = ["decode_strict", "encode_unpadded"]
