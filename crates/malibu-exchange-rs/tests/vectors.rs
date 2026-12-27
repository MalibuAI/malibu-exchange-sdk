//! Golden vector tests mirroring `vectors/verify_vectors.mjs`.

use std::collections::{BTreeMap, BTreeSet};

use malibu_exchange_rs::{
    base64url, verify_adjustment, verify_adjustments, verify_receipt_bundle, verify_signed_bid,
    DetachedEnvelope, KeyRing, PublicKeyEntry, ReceiptBundle, VerifiedReceipt,
};
use serde_json::Value;

const VECTORS_JSON: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../vectors/receipt-v1.json"
));

fn vectors() -> Value {
    serde_json::from_str(VECTORS_JSON).expect("vectors/receipt-v1.json parses")
}

fn publish_key(kid: &str, b64: &str) -> PublicKeyEntry {
    PublicKeyEntry {
        kid: kid.to_owned(),
        purpose: "both".to_owned(),
        pubkey_b64: b64.to_owned(),
        not_before_ms: Some(0),
        not_after_ms: None,
        revoked_at_ms: None,
        compromised_at_ms: None,
        status: "active".to_owned(),
    }
}

fn vector_ring(v: &Value) -> KeyRing {
    let keys = &v["keys"];
    KeyRing::new(vec![
        publish_key(
            keys["exchange_kid"].as_str().unwrap(),
            keys["exchange_pub_b64"].as_str().unwrap(),
        ),
        publish_key(
            keys["provider_kid"].as_str().unwrap(),
            keys["provider_pub_b64"].as_str().unwrap(),
        ),
    ])
}

#[test]
fn golden_bids_verify() {
    let v = vectors();
    let ring = vector_ring(&v);
    let provider_kid = v["keys"]["provider_kid"].as_str().unwrap();

    for name in ["bid_spot", "bid_promo", "bid_hosted"] {
        let raw_bid = &v[name];
        let verified = verify_signed_bid(&ring, raw_bid, 0)
            .unwrap_or_else(|e| panic!("{name} should verify: {e}"));
        assert_eq!(verified.bid.schema, "ce-bid/v1");
        assert_eq!(verified.bid.provider_id, raw_bid["provider_id"]);
        assert_eq!(verified.bid.offer_id, raw_bid["offer_id"]);
        assert_eq!(verified.bid.model_id, raw_bid["model_id"]);
        assert_eq!(verified.bid.publisher_mode, raw_bid["publisher_mode"]);
        assert_eq!(verified.signing.kid, provider_kid);
        assert!(!verified.signing.sig_b64.is_empty());
        assert!(!verified.canonical_bytes.is_empty());
    }

    // Only the provider key can verify a bid, not the exchange key.
    let exchange_only = KeyRing::new(vec![publish_key(
        v["keys"]["exchange_kid"].as_str().unwrap(),
        v["keys"]["exchange_pub_b64"].as_str().unwrap(),
    )]);
    assert!(verify_signed_bid(&exchange_only, &v["bid_spot"], 0).is_err());
}

#[test]
fn golden_receipts_verify() {
    let v = vectors();
    let ring = vector_ring(&v);
    let receipts = v["receipts"].as_array().unwrap();
    assert_eq!(receipts.len(), 8);

    let mut seen: BTreeMap<String, VerifiedReceipt> = BTreeMap::new();
    for rc in receipts {
        let name = rc["name"].as_str().unwrap().to_owned();
        let bundle: ReceiptBundle =
            serde_json::from_value(rc.clone()).expect("receipt bundle shape");
        let verified = verify_receipt_bundle(&ring, &bundle, 0)
            .unwrap_or_else(|e| panic!("{name} should verify: {e}"));

        // core_sha256 matches the signed core envelope bytes.
        let core_raw =
            base64url::decode_strict(rc["core_env"]["raw_jcs_b64"].as_str().unwrap()).unwrap();
        assert_eq!(
            verified.core_sha256,
            malibu_exchange_rs::sha256_hex(&core_raw)
        );
        assert_eq!(verified.buyer.core_sha256, verified.core_sha256);
        assert_eq!(verified.provider.core_sha256, verified.core_sha256);
        assert_eq!(verified.core.job_id.len(), 36);
        seen.insert(name, verified);
    }

    // Assertions from vectors/verify_vectors.mjs.
    assert_eq!(
        seen["vector1_settled"].core.charge.buyer_debit_nanos,
        237300
    );
    assert_eq!(
        seen["vector3_rounding"].core.charge.buyer_debit_nanos,
        238605
    );
    assert_eq!(
        seen["vector3_rounding"]
            .buyer
            .buyer_price
            .fee_rounding_nanos,
        2
    );
    assert_eq!(
        seen["inclusive_reasoning_clamped"]
            .core
            .usage
            .clamped_reasoning_output_tokens,
        1192
    );
    assert_eq!(
        seen["additive_reasoning_clamped"]
            .core
            .usage
            .clamped_reasoning_output_tokens,
        2048
    );
    assert_eq!(seen["cap_held_overflow"].core.charge.cap_held_nanos, 38605);
    assert_eq!(
        seen["promo_zero"].core.offer_id,
        "acme-gpu:example-model-v1-free"
    );
    assert_eq!(seen["promo_zero"].core.charge.buyer_debit_nanos, 0);
    assert_eq!(
        seen["waived_zero_cost"].core.charge.funding_source,
        "WAIVED"
    );
    assert_eq!(seen["waived_zero_cost"].core.split.input_nanos, 0);
    assert_eq!(
        seen["exchange_funded_restart"].core.charge.funding_source,
        "EXCHANGE_FUNDED"
    );
    assert_eq!(seen["exchange_funded_restart"].core.charge.fee_nanos, 0);
}

#[test]
fn golden_adjustments_verify() {
    let v = vectors();
    let ring = vector_ring(&v);
    let adjustments = v["adjustments"].as_array().unwrap();

    let mut envelopes: Vec<DetachedEnvelope> = Vec::new();
    let mut ids = BTreeSet::new();
    let mut directions = BTreeSet::new();
    for raw in adjustments {
        let envelope: DetachedEnvelope = serde_json::from_value(raw.clone()).unwrap();
        let verified = verify_adjustment(&ring, &envelope, 0)
            .unwrap_or_else(|e| panic!("adjustment should verify: {e}"));
        assert!(!verified.raw_bytes.is_empty());
        assert!(ids.insert(verified.adjustment.adjustment_id.clone()));
        directions.insert(verified.adjustment.direction.clone());
        envelopes.push(envelope);
    }
    assert_eq!(ids.len(), 3);
    assert_eq!(
        directions.into_iter().collect::<Vec<_>>(),
        vec!["clawback_provider", "credit_buyer", "credit_provider"]
    );

    let all = verify_adjustments(&ring, &envelopes, 0).unwrap();
    assert_eq!(all.len(), 3);
    // Duplicate adjustment ids are rejected by the list helper.
    let mut duplicated = envelopes.clone();
    duplicated.push(envelopes[0].clone());
    assert!(verify_adjustments(&ring, &duplicated, 0).is_err());
}
