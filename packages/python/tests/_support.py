"""Shared helpers for the Python SDK test-suite."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from malibu_exchange import canonicalize_jcs, encode_unpadded, sha256_hex
from malibu_exchange.receipt import BUYER_SCHEMA, CORE_SCHEMA, PROVIDER_SCHEMA

REPO_ROOT = Path(__file__).resolve().parents[3]


def load_vectors() -> dict[str, Any]:
    return json.loads((REPO_ROOT / "vectors" / "receipt-v1.json").read_text(encoding="utf-8"))


def make_keypair() -> tuple[Ed25519PrivateKey, str]:
    """Return an Ed25519 private key and its raw unpadded base64url public key."""
    private_key = Ed25519PrivateKey.generate()
    raw_public = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return private_key, encode_unpadded(raw_public)


def sign_raw(private_key: Ed25519PrivateKey, kid: str, schema: str, raw_bytes: bytes) -> dict[str, str]:
    message = f"{schema}\n".encode("utf-8") + raw_bytes
    signature = private_key.sign(message)
    return {
        "schema": schema,
        "kid": kid,
        "raw_jcs_b64": encode_unpadded(raw_bytes),
        "sig_b64": encode_unpadded(signature),
    }


def make_detached_envelope(
    private_key: Ed25519PrivateKey, kid: str, schema: str, payload: dict[str, Any]
) -> dict[str, str]:
    raw = canonicalize_jcs(payload).encode("utf-8")
    return sign_raw(private_key, kid, schema, raw)


def make_signed_bid(private_key: Ed25519PrivateKey, kid: str, unsigned_bid: dict[str, Any]) -> dict[str, Any]:
    raw = canonicalize_jcs(unsigned_bid).encode("utf-8")
    message = b"ce-bid/v1\n" + raw
    signed = copy.deepcopy(unsigned_bid)
    signed["signing"] = {"kid": kid, "sig_b64": encode_unpadded(private_key.sign(message))}
    return signed


def re_sign_receipt(
    payloads: dict[str, dict[str, Any]],
    private_key: Ed25519PrivateKey,
    kid: str = "k1",
) -> dict[str, dict[str, str]]:
    core_raw = canonicalize_jcs(payloads["core"]).encode("utf-8")
    core_sha = sha256_hex(core_raw)
    return {
        "core_env": sign_raw(private_key, kid, CORE_SCHEMA, core_raw),
        "buyer_env": make_detached_envelope(
            private_key, kid, BUYER_SCHEMA, {**payloads["buyer"], "core_sha256": core_sha}
        ),
        "provider_env": make_detached_envelope(
            private_key, kid, PROVIDER_SCHEMA, {**payloads["provider"], "core_sha256": core_sha}
        ),
    }
