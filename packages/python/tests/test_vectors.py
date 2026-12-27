"""Golden vector tests for the Python SDK (mirrors vectors/verify_vectors.mjs)."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from _support import load_vectors

from malibu_exchange import (
    KeyRing,
    verify_adjustments,
    verify_receipt_bundle,
    verify_signed_bid,
    verify_signed_bid_str,
)


class VectorTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.bundle = load_vectors()
        cls.exchange_ring = KeyRing.from_raw(
            cls.bundle["keys"]["exchange_kid"],
            cls.bundle["keys"]["exchange_pub_b64"],
            "receipt",
        )
        cls.provider_ring = KeyRing.from_raw(
            cls.bundle["keys"]["provider_kid"],
            cls.bundle["keys"]["provider_pub_b64"],
            "bid",
        )

    def test_all_signed_bids_verify(self) -> None:
        for key in ("bid_spot", "bid_promo", "bid_hosted"):
            with self.subTest(key=key):
                verified = verify_signed_bid(self.provider_ring, self.bundle[key], 0)
                self.assertEqual(verified.bid["schema"], "ce-bid/v1")
                self.assertEqual(verified.signing["kid"], self.bundle["keys"]["provider_kid"])
                self.assertEqual(verified.bid["offer_id"], self.bundle[key]["offer_id"])
                self.assertEqual(verified.bid["model_id"], self.bundle[key]["model_id"])
                self.assertTrue(verified.canonical_bytes)
        from_string = verify_signed_bid_str(
            self.provider_ring, json.dumps(self.bundle["bid_spot"]), 0
        )
        self.assertEqual(from_string.bid["offer_id"], self.bundle["bid_spot"]["offer_id"])

    def test_all_receipt_bundles_verify_and_keep_vector_assertions(self) -> None:
        seen = {}
        for rc in self.bundle["receipts"]:
            with self.subTest(name=rc["name"]):
                verified = verify_receipt_bundle(self.exchange_ring, rc, 0)
                self.assertEqual(verified.buyer["core_sha256"], verified.core_sha256)
                self.assertEqual(verified.provider["core_sha256"], verified.core_sha256)
                self.assertEqual(len(verified.core["job_id"]), 36)
                seen[rc["name"]] = verified

        self.assertEqual(len(seen), 8)
        self.assertEqual(seen["vector1_settled"].core["charge"]["buyer_debit_nanos"], 237300)
        self.assertEqual(seen["vector3_rounding"].core["charge"]["buyer_debit_nanos"], 238605)
        self.assertEqual(seen["vector3_rounding"].buyer["buyer_price"]["fee_rounding_nanos"], 2)
        self.assertEqual(
            seen["inclusive_reasoning_clamped"].core["usage"]["clamped_reasoning_output_tokens"],
            1192,
        )
        self.assertEqual(
            seen["additive_reasoning_clamped"].core["usage"]["clamped_reasoning_output_tokens"],
            2048,
        )
        self.assertEqual(seen["cap_held_overflow"].core["charge"]["cap_held_nanos"], 38605)
        self.assertEqual(seen["promo_zero"].core["offer_id"], "acme-gpu:example-model-v1-free")
        self.assertEqual(seen["promo_zero"].core["charge"]["buyer_debit_nanos"], 0)
        self.assertEqual(seen["waived_zero_cost"].core["charge"]["funding_source"], "WAIVED")
        self.assertEqual(seen["waived_zero_cost"].core["split"]["input_nanos"], 0)
        self.assertEqual(
            seen["exchange_funded_restart"].core["charge"]["funding_source"], "EXCHANGE_FUNDED"
        )
        self.assertEqual(seen["exchange_funded_restart"].core["charge"]["fee_nanos"], 0)

    def test_all_adjustments_verify_with_distinct_ids_and_directions(self) -> None:
        verified = verify_adjustments(self.exchange_ring, self.bundle["adjustments"], 0)
        self.assertEqual(len(verified), 3)
        ids = {item.adjustment["adjustment_id"] for item in verified}
        directions = sorted(item.adjustment["direction"] for item in verified)
        self.assertEqual(len(ids), 3)
        self.assertEqual(directions, ["clawback_provider", "credit_buyer", "credit_provider"])

    def test_key_ring_accepts_wrapped_and_bare_documents(self) -> None:
        entry = {
            "kid": self.bundle["keys"]["exchange_kid"],
            "purpose": "both",
            "pubkey_b64": self.bundle["keys"]["exchange_pub_b64"],
            "status": "active",
            "not_before_ms": 0,
            "not_after_ms": None,
            "revoked_at_ms": None,
            "compromised_at_ms": None,
        }
        wrapped = KeyRing.from_json({"keys": [entry]})
        bare = KeyRing.from_json(json.dumps([entry]))
        self.assertEqual(len(wrapped.entries), 1)
        self.assertEqual(bare.get(self.bundle["keys"]["exchange_kid"]).kid, self.bundle["keys"]["exchange_kid"])
        verified = verify_adjustments(wrapped, self.bundle["adjustments"], 0)
        self.assertEqual(len(verified), 3)


if __name__ == "__main__":
    unittest.main()
