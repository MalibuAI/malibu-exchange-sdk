"""Negative tests: tampering, encoding, key windows, isolation and arithmetic."""

from __future__ import annotations

import copy
import json
import sys
import unittest
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _support import (
    load_vectors,
    make_detached_envelope,
    make_keypair,
    make_signed_bid,
    re_sign_receipt,
    sign_raw,
)

from malibu_exchange import (
    ADJUSTMENT_SCHEMA,
    BUYER_SCHEMA,
    CORE_SCHEMA,
    KeyRing,
    MalibuError,
    PROVIDER_SCHEMA,
    canonicalize_jcs,
    decode_strict,
    encode_unpadded,
    parse_canonical_object,
    verify_adjustment,
    verify_adjustments,
    verify_detached_envelope,
    verify_receipt_bundle,
    verify_signed_bid,
)


def raw_payload(envelope: dict[str, str]) -> bytes:
    return decode_strict(envelope["raw_jcs_b64"])


def parsed_payload(envelope: dict[str, str]) -> dict[str, Any]:
    return json.loads(raw_payload(envelope).decode("utf-8"))


class NegativeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.bundle = load_vectors()
        cls.exchange_ring = KeyRing.from_raw(
            cls.bundle["keys"]["exchange_kid"],
            cls.bundle["keys"]["exchange_pub_b64"],
            "receipt",
        )
        cls.sample_receipt = next(
            rc for rc in cls.bundle["receipts"] if rc["name"] == "vector1_settled"
        )
        cls.sample_adjustment = cls.bundle["adjustments"][0]

    def assert_error(self, code: str, fn: Callable[[], Any]) -> MalibuError:
        with self.assertRaises(MalibuError) as ctx:
            fn()
        self.assertEqual(ctx.exception.code, code, str(ctx.exception))
        return ctx.exception

    def test_base64url_strict_decoding(self) -> None:
        self.assertEqual(decode_strict("AA"), b"\x00")
        self.assertEqual(decode_strict("AAA"), b"\x00\x00")
        self.assertEqual(decode_strict("-_8"), b"\xfb\xff")
        self.assertEqual(encode_unpadded(b"\xfb\xff"), "-_8")
        self.assertEqual(encode_unpadded(b"\x00"), "AA")
        for bad in ("AA==", "AAA=", "A+AA", "A/AA", "AA A", "AA\n", "AAAAA", "AB", "AAB"):
            with self.subTest(bad=bad):
                self.assert_error("base64url", lambda bad=bad: decode_strict(bad))

    def test_canonical_jcs_rules(self) -> None:
        value = {
            "z": [None, 0, 9007199254740991, "ok/é"],
            "a": "line\n\"quoted\"\\\x01\b\f\r\t",
            "é": True,
            "b": 1,
        }
        self.assertEqual(
            canonicalize_jcs(value),
            '{"a":"line\\n\\"quoted\\"\\\\\\u0001\\b\\f\\r\\t","b":1,'
            '"z":[null,0,9007199254740991,"ok/é"],"é":true}',
        )
        # U+1F600 is a surrogate pair (0xD83D 0xDE00), sorting before U+E000 in UTF-16 order.
        self.assertEqual(
            canonicalize_jcs({"\U0001f600": 2, "\ue000": 1}),
            '{"😀":2,"\ue000":1}',
        )
        for unsafe in (-1, 1.5, 9007199254740992, float("inf")):
            with self.subTest(unsafe=unsafe):
                self.assert_error("unsafe_number", lambda unsafe=unsafe: canonicalize_jcs({"a": unsafe}))
        self.assert_error("json", lambda: canonicalize_jcs({"a": "\ud800"}))

    def test_parse_canonical_object_rules(self) -> None:
        self.assertEqual(parse_canonical_object(b'{"a":1,"b":"x"}'), {"a": 1, "b": "x"})
        cases = {
            b'{"a": 1}': "non_canonical_jcs",
            b'{"b":1,"a":2}': "non_canonical_jcs",
            b'{"a":1,"a":1}': "non_canonical_jcs",
            b'{"a":1.0}': "unsafe_number",
            b'{"a":-1}': "unsafe_number",
            b'{"a":9007199254740992}': "unsafe_number",
            b'{"a":1e400}': "unsafe_number",
            b'{"exchange_sig":"x"}': "forbidden_exchange_sig",
            b"[1,2]": "not_object",
            b'{"a":"\\ud800"}': "json",
            b'{"a":NaN}': "json",
            b"\xff\xfe": "utf8",
        }
        for raw, code in cases.items():
            with self.subTest(raw=raw):
                self.assert_error(code, lambda raw=raw: parse_canonical_object(raw))

    def test_tampered_signature_and_envelope_fields(self) -> None:
        env = self.sample_receipt["core_env"]
        sig_bytes = bytearray(decode_strict(env["sig_b64"]))
        sig_bytes[0] ^= 0x01
        tampered = {**env, "sig_b64": encode_unpadded(bytes(sig_bytes))}
        self.assert_error(
            "bad_signature",
            lambda: verify_detached_envelope(self.exchange_ring, tampered, CORE_SCHEMA, 0),
        )
        self.assert_error(
            "base64url",
            lambda: verify_detached_envelope(
                self.exchange_ring, {**env, "sig_b64": env["sig_b64"] + "="}, CORE_SCHEMA, 0
            ),
        )
        self.assert_error(
            "base64url",
            lambda: verify_detached_envelope(
                self.exchange_ring, {**env, "sig_b64": env["sig_b64"] + "+"}, CORE_SCHEMA, 0
            ),
        )
        self.assert_error(
            "base64url",
            lambda: verify_detached_envelope(
                self.exchange_ring, {**env, "sig_b64": env["sig_b64"][:5]}, CORE_SCHEMA, 0
            ),
        )
        # Non-canonical trailing bits in the final base64url character.
        alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        last_index = alphabet.index(env["sig_b64"][-1])
        tweaked = (last_index & 0b111100) | (1 if (last_index & 0b11) == 0 else 0)
        non_canonical = env["sig_b64"][:-1] + alphabet[tweaked]
        self.assertNotEqual(non_canonical, env["sig_b64"])
        self.assert_error(
            "base64url",
            lambda: verify_detached_envelope(
                self.exchange_ring, {**env, "sig_b64": non_canonical}, CORE_SCHEMA, 0
            ),
        )
        self.assert_error(
            "invalid_envelope",
            lambda: verify_detached_envelope(
                self.exchange_ring,
                {**env, "sig_b64": encode_unpadded(b"\x00" * 32)},
                CORE_SCHEMA,
                0,
            ),
        )
        self.assert_error(
            "schema_mismatch",
            lambda: verify_detached_envelope(self.exchange_ring, env, BUYER_SCHEMA, 0),
        )
        self.assert_error(
            "invalid_envelope",
            lambda: verify_detached_envelope(self.exchange_ring, {**env, "kid": ""}, CORE_SCHEMA, 0),
        )
        self.assert_error(
            "unknown_key",
            lambda: verify_detached_envelope(self.exchange_ring, {**env, "kid": "nope"}, CORE_SCHEMA, 0),
        )
        self.assert_error(
            "invalid_envelope",
            lambda: verify_detached_envelope(self.exchange_ring, {"schema": "x"}, CORE_SCHEMA, 0),
        )

    def test_signed_non_canonical_payloads_are_rejected(self) -> None:
        private_key, pubkey_b64 = make_keypair()
        ring = KeyRing.from_raw("test-k", pubkey_b64)
        cases = [
            (b'{"b":1,"a":2}', "non_canonical_jcs"),
            (b'{"a": 1}', "non_canonical_jcs"),
            (b'{"a":1,"a":1}', "non_canonical_jcs"),
            (b'{"a":1.0}', "unsafe_number"),
            (b'{"a":-1}', "unsafe_number"),
            (b'{"a":9007199254740992}', "unsafe_number"),
            (b'{"exchange_sig":"x"}', "forbidden_exchange_sig"),
            (b"[1,2]", "not_object"),
            (b'{"a":"\\ud800"}', "json"),
        ]
        for raw, code in cases:
            with self.subTest(raw=raw):
                env = sign_raw(private_key, "test-k", CORE_SCHEMA, raw)
                self.assert_error(code, lambda env=env: verify_detached_envelope(ring, env, CORE_SCHEMA, 0))
        invalid_utf8 = sign_raw(private_key, "test-k", CORE_SCHEMA, b"\xff\xfe")
        self.assert_error(
            "utf8", lambda: verify_detached_envelope(ring, invalid_utf8, CORE_SCHEMA, 0)
        )

    def test_key_validity_windows_revocation_compromise_purpose_and_length(self) -> None:
        private_key, pubkey_b64 = make_keypair()
        payload = canonicalize_jcs({"schema": CORE_SCHEMA}).encode("utf-8")
        valid_env = sign_raw(private_key, "k1", CORE_SCHEMA, payload)

        def ring_with(**overrides: Any) -> KeyRing:
            entry = {
                "kid": "k1",
                "purpose": "receipt",
                "pubkey_b64": pubkey_b64,
                "status": "active",
                "not_before_ms": 100,
                "not_after_ms": 200,
                "revoked_at_ms": None,
                "compromised_at_ms": None,
                **overrides,
            }
            return KeyRing([entry])

        window = ring_with()
        self.assert_error(
            "key_not_usable", lambda: verify_detached_envelope(window, valid_env, CORE_SCHEMA, 99)
        )
        verify_detached_envelope(window, valid_env, CORE_SCHEMA, 100)
        verify_detached_envelope(window, valid_env, CORE_SCHEMA, 200)
        self.assert_error(
            "key_not_usable", lambda: verify_detached_envelope(window, valid_env, CORE_SCHEMA, 201)
        )

        revoked = ring_with(revoked_at_ms=150)
        verify_detached_envelope(revoked, valid_env, CORE_SCHEMA, 149)
        self.assert_error(
            "key_not_usable", lambda: verify_detached_envelope(revoked, valid_env, CORE_SCHEMA, 150)
        )

        compromised_status = ring_with(status="compromised")
        self.assert_error(
            "key_not_usable",
            lambda: verify_detached_envelope(compromised_status, valid_env, CORE_SCHEMA, 100),
        )
        compromised_at = ring_with(compromised_at_ms=1000)
        self.assert_error(
            "key_not_usable",
            lambda: verify_detached_envelope(compromised_at, valid_env, CORE_SCHEMA, 100),
        )
        bid_only = ring_with(purpose="bid")
        self.assert_error(
            "key_not_usable", lambda: verify_detached_envelope(bid_only, valid_env, CORE_SCHEMA, 100)
        )
        short_ring = KeyRing.from_raw("k1", encode_unpadded(b"\x00" * 31))
        self.assert_error(
            "invalid_key", lambda: verify_detached_envelope(short_ring, valid_env, CORE_SCHEMA, 0)
        )

        bid_unsigned = copy.deepcopy(self.bundle["bid_spot"])
        del bid_unsigned["signing"]
        signed_bid = make_signed_bid(private_key, "k1", bid_unsigned)
        receipt_only = ring_with(purpose="receipt", not_before_ms=0, not_after_ms=None)
        self.assert_error("key_not_usable", lambda: verify_signed_bid(receipt_only, signed_bid, 0))
        bid_ring = ring_with(purpose="bid", not_before_ms=0, not_after_ms=None)
        self.assertEqual(verify_signed_bid(bid_ring, signed_bid, 0).bid["schema"], "ce-bid/v1")

    def test_receipt_bundle_tampering(self) -> None:
        private_key, pubkey_b64 = make_keypair()
        ring = KeyRing.from_raw("k1", pubkey_b64)
        base = {
            "core": parsed_payload(self.sample_receipt["core_env"]),
            "buyer": parsed_payload(self.sample_receipt["buyer_env"]),
            "provider": parsed_payload(self.sample_receipt["provider_env"]),
        }
        valid = re_sign_receipt(base, private_key)
        verified = verify_receipt_bundle(ring, valid, 0)
        self.assertEqual(verified.core["offer_id"], base["core"]["offer_id"])

        self.assert_error(
            "missing_provider_envelope",
            lambda: verify_receipt_bundle(
                ring, {"core_env": valid["core_env"], "buyer_env": valid["buyer_env"]}, 0
            ),
        )

        def resign(core=None, buyer=None, provider=None):
            return re_sign_receipt(
                {
                    "core": base["core"] if core is None else core,
                    "buyer": base["buyer"] if buyer is None else buyer,
                    "provider": base["provider"] if provider is None else provider,
                },
                private_key,
            )

        core_with_buyer = {**base["core"], "buyer_account_id": "acct-1"}
        self.assert_error(
            "role_isolation", lambda: verify_receipt_bundle(ring, resign(core=core_with_buyer), 0)
        )
        core_with_tag = {**base["core"], "tag": "t"}
        self.assert_error(
            "role_isolation", lambda: verify_receipt_bundle(ring, resign(core=core_with_tag), 0)
        )
        buyer_with_upstream = {**base["buyer"], "upstream_offer_id": "up"}
        self.assert_error(
            "role_isolation", lambda: verify_receipt_bundle(ring, resign(buyer=buyer_with_upstream), 0)
        )

        bad_core_sha = make_detached_envelope(
            private_key, "k1", BUYER_SCHEMA, {**base["buyer"], "core_sha256": "0" * 64}
        )
        self.assert_error(
            "core_sha256_mismatch",
            lambda: verify_receipt_bundle(ring, {**valid, "buyer_env": bad_core_sha}, 0),
        )

        split_mismatch = resign(
            core={**base["core"], "split": {**base["core"]["split"], "input_nanos": base["core"]["split"]["input_nanos"] + 1}}
        )
        self.assert_error(
            "arithmetic_check", lambda: verify_receipt_bundle(ring, split_mismatch, 0)
        )

        display_mismatch = resign(
            buyer={
                **base["buyer"],
                "buyer_price": {
                    **base["buyer"]["buyer_price"],
                    "fee_rounding_nanos": base["buyer"]["buyer_price"]["fee_rounding_nanos"] + 1,
                },
            }
        )
        self.assert_error(
            "arithmetic_check", lambda: verify_receipt_bundle(ring, display_mismatch, 0)
        )

        debit_mismatch = resign(
            core={
                **base["core"],
                "charge": {
                    **base["core"]["charge"],
                    "buyer_debit_nanos": base["core"]["charge"]["buyer_debit_nanos"] + 1,
                },
            }
        )
        self.assert_error(
            "arithmetic_check", lambda: verify_receipt_bundle(ring, debit_mismatch, 0)
        )

        over_authorized = resign(
            buyer={
                **base["buyer"],
                "authorized_nanos": base["buyer"]["buyer_price"]["total_nanos"] - 1,
            }
        )
        self.assert_error(
            "arithmetic_check", lambda: verify_receipt_bundle(ring, over_authorized, 0)
        )

        missing_field = {key: value for key, value in base["core"].items() if key != "offer_id"}
        self.assert_error(
            "invalid_payload", lambda: verify_receipt_bundle(ring, resign(core=missing_field), 0)
        )

    def test_adjustment_negative_cases(self) -> None:
        verify_adjustment(self.exchange_ring, self.sample_adjustment, 0)
        self.assert_error(
            "invalid_payload",
            lambda: verify_adjustments(
                self.exchange_ring, [self.sample_adjustment, self.sample_adjustment], 0
            ),
        )
        self.assert_error(
            "schema_mismatch",
            lambda: verify_adjustment(self.exchange_ring, self.sample_receipt["core_env"], 0),
        )
        self.assert_error(
            "unknown_key",
            lambda: verify_adjustment(
                self.exchange_ring, {**self.sample_adjustment, "kid": "other"}, 0
            ),
        )
        private_key, pubkey_b64 = make_keypair()
        ring = KeyRing.from_raw("k1", pubkey_b64)
        payload = parsed_payload(self.sample_adjustment)
        del payload["direction"]
        env = make_detached_envelope(private_key, "k1", ADJUSTMENT_SCHEMA, payload)
        self.assert_error("invalid_payload", lambda: verify_adjustment(ring, env, 0))

    def test_bid_negative_cases(self) -> None:
        unsigned = copy.deepcopy(self.bundle["bid_spot"])
        del unsigned["signing"]
        private_key, pubkey_b64 = make_keypair()
        ring = KeyRing.from_raw("k1", pubkey_b64)
        signed = make_signed_bid(private_key, "k1", unsigned)
        self.assertEqual(verify_signed_bid(ring, signed, 0).bid["offer_id"], unsigned["offer_id"])

        self.assert_error(
            "bad_signature",
            lambda: verify_signed_bid(ring, {**signed, "offer_id": "other-offer"}, 0),
        )
        no_signing = {key: value for key, value in signed.items() if key != "signing"}
        self.assert_error("invalid_bid", lambda: verify_signed_bid(ring, no_signing, 0))
        wrong_schema = make_signed_bid(private_key, "k1", {**unsigned, "schema": "ce-bid/v2"})
        self.assert_error("schema_mismatch", lambda: verify_signed_bid(ring, wrong_schema, 0))
        with_exchange_sig = make_signed_bid(private_key, "k1", {**unsigned, "exchange_sig": "x"})
        self.assert_error(
            "forbidden_exchange_sig", lambda: verify_signed_bid(ring, with_exchange_sig, 0)
        )
        short_sig = {**signed, "signing": {"kid": "k1", "sig_b64": encode_unpadded(b"\x00" * 10)}}
        self.assert_error("invalid_bid", lambda: verify_signed_bid(ring, short_sig, 0))

    def test_provider_envelope_schema_mismatch(self) -> None:
        private_key, pubkey_b64 = make_keypair()
        ring = KeyRing.from_raw("k1", pubkey_b64)
        base = {
            "core": parsed_payload(self.sample_receipt["core_env"]),
            "buyer": parsed_payload(self.sample_receipt["buyer_env"]),
            "provider": parsed_payload(self.sample_receipt["provider_env"]),
        }
        valid = re_sign_receipt(base, private_key)
        bad_provider = make_detached_envelope(private_key, "k1", BUYER_SCHEMA, base["provider"])
        bad_bundle = {**valid, "provider_env": bad_provider}
        self.assert_error(
            "schema_mismatch", lambda: verify_receipt_bundle(ring, bad_bundle, 0)
        )


if __name__ == "__main__":
    unittest.main()
