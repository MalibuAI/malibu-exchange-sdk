//! Detached Ed25519 envelope verification.

use ed25519_dalek::Signature;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::base64url;
use crate::jcs;
use crate::keys::{KeyPurpose, KeyRing};
use crate::Error;

/// A detached Ed25519-signed JSON envelope (OpenAPI `DetachedEnvelope`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DetachedEnvelope {
    /// Envelope schema, e.g. `ce-receipt-core/v1`.
    pub schema: String,
    /// Key identifier of the exchange key that signed it.
    pub kid: String,
    /// Unpadded base64url of the exact canonical JCS bytes that were signed.
    pub raw_jcs_b64: String,
    /// Unpadded base64url of the 64-byte Ed25519 signature.
    pub sig_b64: String,
}

/// Result of a verified detached envelope.
#[derive(Debug, Clone, PartialEq)]
pub struct VerifiedEnvelope {
    /// The exact signed canonical JCS bytes.
    pub raw_bytes: Vec<u8>,
    /// The parsed canonical JSON object.
    pub parsed: Value,
}

/// Verify a detached envelope against `ring` at `ref_time_ms`.
///
/// Order of checks (spec section 2 and 3):
/// 1. `schema` equals `expected_schema`
/// 2. strict unpadded base64url decoding of the payload and signature
/// 3. Ed25519 signature over `schema + "\n" || raw_jcs_bytes`, checked
///    *before* parsing the JSON
/// 4. strict UTF-8, JSON object root, no `exchange_sig`, safe numbers and
///    byte-for-byte canonical JCS roundtrip.
pub fn verify_detached_envelope(
    ring: &KeyRing,
    envelope: &DetachedEnvelope,
    expected_schema: &str,
    ref_time_ms: u64,
) -> Result<VerifiedEnvelope, Error> {
    if envelope.schema != expected_schema {
        return Err(Error::SchemaMismatch {
            expected: expected_schema.to_owned(),
            actual: envelope.schema.clone(),
        });
    }
    if envelope.kid.is_empty() {
        return Err(Error::InvalidEnvelope("empty kid".to_owned()));
    }

    let raw_bytes = base64url::decode_strict(&envelope.raw_jcs_b64)?;
    let sig_bytes = base64url::decode_strict(&envelope.sig_b64)?;
    let sig_array: [u8; 64] = sig_bytes.try_into().map_err(|v: Vec<u8>| {
        Error::InvalidEnvelope(format!("signature must be 64 bytes, got {}", v.len()))
    })?;
    let signature = Signature::from_bytes(&sig_array);

    let verifying_key = ring.verifying_key_for(&envelope.kid, KeyPurpose::Receipt, ref_time_ms)?;

    let mut message = Vec::with_capacity(envelope.schema.len() + 1 + raw_bytes.len());
    message.extend_from_slice(envelope.schema.as_bytes());
    message.push(b'\n');
    message.extend_from_slice(&raw_bytes);

    verifying_key
        .verify_strict(&message, &signature)
        .map_err(|_| Error::BadSignature {
            schema: envelope.schema.clone(),
            kid: envelope.kid.clone(),
        })?;

    let parsed = jcs::parse_canonical_object(&raw_bytes)?;
    Ok(VerifiedEnvelope { raw_bytes, parsed })
}
