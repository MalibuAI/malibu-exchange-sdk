//! Negative tests: tampered bytes, malformed encodings, key windows, binding,
//! arithmetic and role-isolation failures.

use ed25519_dalek::{Signer, SigningKey};
use malibu_exchange_rs::{
    base64url, jcs, verify_adjustment, verify_detached_envelope, verify_receipt_bundle,
    verify_signed_bid, DetachedEnvelope, Error, KeyPurpose, KeyRing, PublicKeyEntry, ReceiptBundle,
    ADJUSTMENT_SCHEMA, BUYER_SCHEMA, CORE_SCHEMA, PROVIDER_SCHEMA,
};
use serde_json::{json, Value};

const VECTORS_JSON: &str = include_str!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../vectors/receipt-v1.json"
));

fn vectors() -> Value {
    serde_json::from_str(VECTORS_JSON).unwrap()
}

fn test_keyring() -> (SigningKey, KeyRing) {
    let signing = SigningKey::from_bytes(&[7u8; 32]);
    let public = base64url::encode_unpadded(signing.verifying_key().as_bytes());
    let ring = KeyRing::from_raw("test-k", &public).unwrap();
    (signing, ring)
}

fn raw_envelope(schema: &str, kid: &str, raw: &[u8], signing: &SigningKey) -> DetachedEnvelope {
    let mut message = schema.as_bytes().to_vec();
    message.push(b'\n');
    message.extend_from_slice(raw);
    let signature = signing.sign(&message);
    DetachedEnvelope {
        schema: schema.to_owned(),
        kid: kid.to_owned(),
        raw_jcs_b64: base64url::encode_unpadded(raw),
        sig_b64: base64url::encode_unpadded(&signature.to_bytes()),
    }
}

fn value_envelope(
    schema: &str,
    kid: &str,
    value: &Value,
    signing: &SigningKey,
) -> DetachedEnvelope {
    let canonical = jcs::canonicalize(value).unwrap();
    raw_envelope(schema, kid, canonical.as_bytes(), signing)
}

fn key_entry(kid: &str, public: &str) -> PublicKeyEntry {
    PublicKeyEntry {
        kid: kid.to_owned(),
        purpose: "both".to_owned(),
        pubkey_b64: public.to_owned(),
        not_before_ms: Some(0),
        not_after_ms: None,
        revoked_at_ms: None,
        compromised_at_ms: None,
        status: "active".to_owned(),
    }
}

#[test]
fn base64url_strictness() {
    assert_eq!(base64url::decode_strict("AA").unwrap(), vec![0]);
    assert!(base64url::decode_strict("").unwrap().is_empty());
    // Padding forbidden.
    assert!(matches!(
        base64url::decode_strict("AA=="),
        Err(Error::Base64Url(_))
    ));
    // Invalid alphabet characters.
    assert!(base64url::decode_strict("A+AA").is_err());
    assert!(base64url::decode_strict("A/AA").is_err());
    assert!(base64url::decode_strict("AA A").is_err());
    // len % 4 == 1.
    assert!(base64url::decode_strict("AAAAA").is_err());
    // Non-canonical trailing bits.
    assert!(base64url::decode_strict("AB").is_err());
    assert!(base64url::decode_strict("AAB").is_err());
    assert!(base64url::decode_strict("AAE").is_ok());
}

#[test]
fn detached_envelope_positive_and_tampering() {
    let (signing, ring) = test_keyring();
    let value = json!({"a": 1, "b": ["x", null, true]});
    let good = value_envelope("ce-test/v1", "test-k", &value, &signing);
    assert!(verify_detached_envelope(&ring, &good, "ce-test/v1", 0).is_ok());

    // Tampered payload bytes (signature checked before JSON parsing).
    let mut raw = base64url::decode_strict(&good.raw_jcs_b64).unwrap();
    let pos = raw.iter().position(|b| *b == b'1').unwrap();
    raw[pos] = b'2';
    let mut tampered = good.clone();
    tampered.raw_jcs_b64 = base64url::encode_unpadded(&raw);
    assert!(matches!(
        verify_detached_envelope(&ring, &tampered, "ce-test/v1", 0),
        Err(Error::BadSignature { .. })
    ));

    // Tampered signature.
    let mut bad_sig = good.clone();
    let mut sig = bad_sig.sig_b64.into_bytes();
    sig[0] = if sig[0] == b'A' { b'B' } else { b'A' };
    bad_sig.sig_b64 = String::from_utf8(sig).unwrap();
    assert!(matches!(
        verify_detached_envelope(&ring, &bad_sig, "ce-test/v1", 0),
        Err(Error::BadSignature { .. })
    ));

    // Signature with the wrong length.
    let mut short_sig = good.clone();
    short_sig.sig_b64 = base64url::encode_unpadded(&[0u8; 63]);
    assert!(matches!(
        verify_detached_envelope(&ring, &short_sig, "ce-test/v1", 0),
        Err(Error::InvalidEnvelope(_))
    ));

    // Schema mismatch and unknown kid.
    assert!(matches!(
        verify_detached_envelope(&ring, &good, "ce-other/v1", 0),
        Err(Error::SchemaMismatch { .. })
    ));
    let mut unknown_kid = good.clone();
    unknown_kid.kid = "nope".to_owned();
    assert!(matches!(
        verify_detached_envelope(&ring, &unknown_kid, "ce-test/v1", 0),
        Err(Error::UnknownKey(_))
    ));

    // Payload padded in base64url.
    let mut padded = good.clone();
    padded.raw_jcs_b64.push('=');
    assert!(matches!(
        verify_detached_envelope(&ring, &padded, "ce-test/v1", 0),
        Err(Error::Base64Url(_))
    ));
}

#[test]
fn detached_envelope_rejects_non_canonical_and_unsafe_payloads() {
    let (signing, ring) = test_keyring();
    let check = |raw: &[u8]| {
        let env = raw_envelope("ce-test/v1", "test-k", raw, &signing);
        verify_detached_envelope(&ring, &env, "ce-test/v1", 0)
    };

    // Unsorted object keys.
    assert!(matches!(
        check(br#"{"b":1,"a":2}"#),
        Err(Error::NonCanonicalJcs(_))
    ));
    // Insignificant whitespace.
    assert!(matches!(
        check(br#"{"a": 1}"#),
        Err(Error::NonCanonicalJcs(_))
    ));
    // Duplicate keys cannot survive the roundtrip.
    assert!(matches!(
        check(br#"{"a":1,"a":1}"#),
        Err(Error::NonCanonicalJcs(_))
    ));
    // Numbers must be safe non-negative integers.
    for raw in [
        &br#"{"a":-1}"#[..],
        &br#"{"a":1.5}"#[..],
        &br#"{"a":1e2}"#[..],
        &br#"{"a":9007199254740992}"#[..],
        &br#"{"a":[{"b":1.0}]}"#[..],
    ] {
        assert!(
            matches!(check(raw), Err(Error::UnsafeNumber(_))),
            "expected UnsafeNumber for {:?}",
            String::from_utf8_lossy(raw)
        );
    }
    // exchange_sig inside the signed payload.
    assert!(matches!(
        check(br#"{"exchange_sig":"x"}"#),
        Err(Error::ForbiddenExchangeSig)
    ));
    // Root must be an object.
    assert!(matches!(check(br#"[1,2]"#), Err(Error::NotAnObject)));
    // Invalid UTF-8.
    assert!(matches!(check(b"\xff\xfe"), Err(Error::InvalidUtf8)));
    // Lone surrogate escape is rejected as JSON.
    assert!(matches!(check(br#"{"a":"\ud800"}"#), Err(Error::Json(_))));

    // A canonical payload with escaped control chars and unicode is accepted.
    let ok = raw_envelope(
        "ce-test/v1",
        "test-k",
        "{\"a\":\"line\\n\\u0001é\",\"b\":9007199254740991}".as_bytes(),
        &signing,
    );
    assert!(verify_detached_envelope(&ring, &ok, "ce-test/v1", 0).is_ok());
}

#[test]
fn key_validity_windows_and_purpose_are_enforced() {
    let (signing, ring) = test_keyring();
    let public = ring.entries()[0].pubkey_b64.clone();
    let env = value_envelope("ce-test/v1", "k1", &json!({"a": 1}), &signing);

    let mut entry = key_entry("k1", &public);
    entry.not_before_ms = Some(100);
    entry.not_after_ms = Some(200);
    let windowed = KeyRing::new(vec![entry.clone()]);

    assert!(verify_detached_envelope(&windowed, &env, "ce-test/v1", 100).is_ok());
    assert!(verify_detached_envelope(&windowed, &env, "ce-test/v1", 200).is_ok());
    assert!(matches!(
        verify_detached_envelope(&windowed, &env, "ce-test/v1", 99),
        Err(Error::KeyNotUsable { .. })
    ));
    assert!(matches!(
        verify_detached_envelope(&windowed, &env, "ce-test/v1", 201),
        Err(Error::KeyNotUsable { .. })
    ));

    let mut revoked = entry.clone();
    revoked.revoked_at_ms = Some(150);
    let revoked_ring = KeyRing::new(vec![revoked]);
    assert!(verify_detached_envelope(&revoked_ring, &env, "ce-test/v1", 149).is_ok());
    assert!(verify_detached_envelope(&revoked_ring, &env, "ce-test/v1", 150).is_err());

    let mut compromised_ts = entry.clone();
    compromised_ts.compromised_at_ms = Some(1);
    let compromised_ring = KeyRing::new(vec![compromised_ts]);
    assert!(verify_detached_envelope(&compromised_ring, &env, "ce-test/v1", 100).is_err());

    let mut compromised_status = entry.clone();
    compromised_status.status = "compromised".to_owned();
    let status_ring = KeyRing::new(vec![compromised_status]);
    assert!(verify_detached_envelope(&status_ring, &env, "ce-test/v1", 100).is_err());

    // Purpose isolation.
    let mut receipt_only = entry;
    receipt_only.purpose = "receipt".to_owned();
    let receipt_ring = KeyRing::new(vec![receipt_only]);
    assert!(receipt_ring
        .verifying_key_for("k1", KeyPurpose::Receipt, 100)
        .is_ok());
    assert!(receipt_ring
        .verifying_key_for("k1", KeyPurpose::Bid, 100)
        .is_err());

    // Raw public keys must be exactly 32 bytes.
    let short = KeyRing::from_raw("k1", &base64url::encode_unpadded(&[1u8; 31])).unwrap();
    assert!(matches!(
        short.verifying_key_for("k1", KeyPurpose::Receipt, 0),
        Err(Error::InvalidKeyLength { len: 31, .. })
    ));
}

fn resign_bundle(
    signing: &SigningKey,
    core: &Value,
    buyer: &Value,
    provider: &Value,
) -> ReceiptBundle {
    // Rebind core_sha256 to the newly signed core envelope so tests that mutate
    // the core reach the arithmetic and role-isolation checks instead of failing
    // on the binding check first.
    let core_env = value_envelope(CORE_SCHEMA, "test-k", core, signing);
    let core_raw = base64url::decode_strict(&core_env.raw_jcs_b64).unwrap();
    let core_sha = malibu_exchange_rs::sha256_hex(&core_raw);
    let mut buyer = buyer.clone();
    buyer["core_sha256"] = json!(core_sha);
    let mut provider = provider.clone();
    provider["core_sha256"] = json!(core_sha);
    ReceiptBundle {
        core_env,
        buyer_env: value_envelope(BUYER_SCHEMA, "test-k", &buyer, signing),
        provider_env: Some(value_envelope(
            PROVIDER_SCHEMA,
            "test-k",
            &provider,
            signing,
        )),
    }
}

fn first_vector_payloads() -> (Value, Value, Value) {
    let v = vectors();
    let rc = &v["receipts"][0];
    let decode = |raw: &str| -> Value {
        let bytes = base64url::decode_strict(raw).unwrap();
        serde_json::from_slice(&bytes).unwrap()
    };
    (
        decode(rc["core_env"]["raw_jcs_b64"].as_str().unwrap()),
        decode(rc["buyer_env"]["raw_jcs_b64"].as_str().unwrap()),
        decode(rc["provider_env"]["raw_jcs_b64"].as_str().unwrap()),
    )
}

#[test]
fn receipt_bundle_binding_arithmetic_and_isolation_are_enforced() {
    let (signing, ring) = test_keyring();
    let (core, buyer, provider) = first_vector_payloads();

    let good = resign_bundle(&signing, &core, &buyer, &provider);
    assert!(verify_receipt_bundle(&ring, &good, 0).is_ok());

    // Core split sum must equal charge.raw_supplier_nanos.
    let mut bad_core = core.clone();
    bad_core["split"]["input_nanos"] =
        json!(bad_core["split"]["input_nanos"].as_u64().unwrap() + 1);
    let bundle = resign_bundle(&signing, &bad_core, &buyer, &provider);
    assert!(verify_receipt_bundle(&ring, &bundle, 0)
        .unwrap_err()
        .to_string()
        .contains("split sum"));

    let mut bad_core = core.clone();
    bad_core["charge"]["raw_supplier_nanos"] =
        json!(bad_core["charge"]["raw_supplier_nanos"].as_u64().unwrap() + 1);
    let bundle = resign_bundle(&signing, &bad_core, &buyer, &provider);
    assert!(verify_receipt_bundle(&ring, &bundle, 0).is_err());

    // buyer.core_sha256 must match the core envelope bytes.
    let mut bad_buyer = buyer.clone();
    bad_buyer["core_sha256"] = json!("0".repeat(64));
    let bundle = ReceiptBundle {
        core_env: value_envelope(CORE_SCHEMA, "test-k", &core, &signing),
        buyer_env: value_envelope(BUYER_SCHEMA, "test-k", &bad_buyer, &signing),
        provider_env: Some(value_envelope(
            PROVIDER_SCHEMA,
            "test-k",
            &provider,
            &signing,
        )),
    };
    assert!(matches!(
        verify_receipt_bundle(&ring, &bundle, 0),
        Err(Error::CoreShaMismatch(_))
    ));

    // provider.core_sha256 must match the core envelope bytes.
    let mut bad_provider = provider.clone();
    bad_provider["core_sha256"] = json!("f".repeat(64));
    let bundle = ReceiptBundle {
        core_env: value_envelope(CORE_SCHEMA, "test-k", &core, &signing),
        buyer_env: value_envelope(BUYER_SCHEMA, "test-k", &buyer, &signing),
        provider_env: Some(value_envelope(
            PROVIDER_SCHEMA,
            "test-k",
            &bad_provider,
            &signing,
        )),
    };
    assert!(matches!(
        verify_receipt_bundle(&ring, &bundle, 0),
        Err(Error::CoreShaMismatch(_))
    ));

    // Display sum + fee_rounding_nanos must equal total_nanos.
    let mut bad_buyer = buyer.clone();
    bad_buyer["buyer_price"]["fee_rounding_nanos"] = json!(
        bad_buyer["buyer_price"]["fee_rounding_nanos"]
            .as_u64()
            .unwrap()
            + 1
    );
    let bundle = resign_bundle(&signing, &core, &bad_buyer, &provider);
    assert!(verify_receipt_bundle(&ring, &bundle, 0).is_err());

    // total_nanos must match core.charge.buyer_debit_nanos.
    let mut bad_buyer = buyer.clone();
    let new_total = bad_buyer["buyer_price"]["total_nanos"].as_u64().unwrap() + 1;
    bad_buyer["buyer_price"]["total_nanos"] = json!(new_total);
    bad_buyer["buyer_price"]["fee_rounding_nanos"] = json!(
        bad_buyer["buyer_price"]["fee_rounding_nanos"]
            .as_u64()
            .unwrap()
            + 1
    );
    let bundle = resign_bundle(&signing, &core, &bad_buyer, &provider);
    let error = verify_receipt_bundle(&ring, &bundle, 0).unwrap_err();
    assert!(
        error.to_string().contains("buyer_debit_nanos"),
        "unexpected error: {error}"
    );

    // total_nanos must not exceed buyer.authorized_nanos.
    let mut bad_buyer = buyer.clone();
    let total = bad_buyer["buyer_price"]["total_nanos"].as_u64().unwrap();
    bad_buyer["authorized_nanos"] = json!(total - 1);
    let bundle = resign_bundle(&signing, &core, &bad_buyer, &provider);
    let error = verify_receipt_bundle(&ring, &bundle, 0).unwrap_err();
    assert!(
        error.to_string().contains("authorized_nanos"),
        "unexpected error: {error}"
    );

    // Role isolation on the core payload.
    for field in ["buyer_account_id", "tag"] {
        let mut bad_core = core.clone();
        bad_core[field] = Value::Null;
        let bundle = resign_bundle(&signing, &bad_core, &buyer, &provider);
        assert!(
            matches!(
                verify_receipt_bundle(&ring, &bundle, 0),
                Err(Error::RoleIsolation(_))
            ),
            "core.{field} should be rejected"
        );
    }
    // Role isolation on the buyer payload.
    for field in [
        "upstream_offer_id",
        "sub_provider_slug",
        "upstream_fee_bps_included",
    ] {
        let mut bad_buyer = buyer.clone();
        bad_buyer[field] = Value::Null;
        let bundle = resign_bundle(&signing, &core, &bad_buyer, &provider);
        assert!(
            matches!(
                verify_receipt_bundle(&ring, &bundle, 0),
                Err(Error::RoleIsolation(_))
            ),
            "buyer.{field} should be rejected"
        );
    }

    // Missing provider envelope.
    let mut missing = good.clone();
    missing.provider_env = None;
    assert!(matches!(
        verify_receipt_bundle(&ring, &missing, 0),
        Err(Error::MissingProviderEnvelope)
    ));

    // Swapped envelope schema.
    let mut swapped = good.clone();
    std::mem::swap(&mut swapped.core_env, &mut swapped.buyer_env);
    assert!(matches!(
        verify_receipt_bundle(&ring, &swapped, 0),
        Err(Error::SchemaMismatch { .. })
    ));
}

#[test]
fn adjustment_and_bid_negative_cases() {
    let (signing, ring) = test_keyring();

    // Adjustment with the wrong schema.
    let adjustment = value_envelope(ADJUSTMENT_SCHEMA, "test-k", &json!({"a": 1}), &signing);
    assert!(verify_adjustment(&ring, &adjustment, 0).is_err()); // missing fields
    let mut wrong_schema = value_envelope(CORE_SCHEMA, "test-k", &json!({"a": 1}), &signing);
    wrong_schema.schema = "ce-receipt-adjustment/v1".to_owned();
    assert!(matches!(
        verify_adjustment(&ring, &wrong_schema, 0),
        Err(Error::BadSignature { .. })
    ));

    // Re-sign the golden spot bid with our test key and verify tampering.
    let v = vectors();
    let original = v["bid_spot"].clone();
    let mut unsigned = original.as_object().unwrap().clone();
    unsigned.remove("signing");
    let unsigned_value = Value::Object(unsigned);
    let canonical = jcs::canonicalize(&unsigned_value).unwrap();
    let mut message = b"ce-bid/v1\n".to_vec();
    message.extend_from_slice(canonical.as_bytes());
    let signature = signing.sign(&message);
    let mut signed = unsigned_value.clone();
    signed["signing"] = json!({
        "kid": "test-k",
        "sig_b64": base64url::encode_unpadded(&signature.to_bytes()),
    });
    let verified = verify_signed_bid(&ring, &signed, 0).unwrap();
    assert_eq!(verified.bid.offer_id, original["offer_id"]);

    // Tampering with a field invalidates the signature.
    let mut tampered = signed.clone();
    tampered["offer_id"] = json!("acme-gpu:evil");
    assert!(matches!(
        verify_signed_bid(&ring, &tampered, 0),
        Err(Error::BadSignature { .. })
    ));

    // Missing signing object.
    assert!(matches!(
        verify_signed_bid(&ring, &unsigned_value, 0),
        Err(Error::InvalidBid(_))
    ));

    // Unknown provider key.
    let mut unknown_kid = signed.clone();
    unknown_kid["signing"]["kid"] = json!("someone-else");
    assert!(matches!(
        verify_signed_bid(&ring, &unknown_kid, 0),
        Err(Error::UnknownKey(_))
    ));

    // Wrong schema.
    let mut wrong_schema = signed.clone();
    wrong_schema["schema"] = json!("ce-bid/v2");
    assert!(matches!(
        verify_signed_bid(&ring, &wrong_schema, 0),
        Err(Error::SchemaMismatch { .. })
    ));

    // Unsafe numbers are rejected by canonicalization.
    let mut unsafe_bid = signed.clone();
    unsafe_bid["seq_epoch"] = json!(9007199254740992u64);
    assert!(matches!(
        verify_signed_bid(&ring, &unsafe_bid, 0),
        Err(Error::UnsafeNumber(_))
    ));

    // Root must be an object.
    assert!(matches!(
        verify_signed_bid(&ring, &json!([1, 2]), 0),
        Err(Error::NotAnObject)
    ));
}
