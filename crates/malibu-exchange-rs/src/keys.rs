//! Public verification keys and key-validity windows.

use ed25519_dalek::VerifyingKey;
use serde::{Deserialize, Serialize};

use crate::base64url;
use crate::Error;

/// What a key may be used to verify.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyPurpose {
    /// Receipt and adjustment envelopes.
    Receipt,
    /// Signed provider bids (`ce-bid/v1`).
    Bid,
}

/// One entry of `/v1/exchange/.well-known/keys.json` (OpenAPI `PublicKeyEntry`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublicKeyEntry {
    /// Key identifier referenced by envelopes (`kid`).
    pub kid: String,
    /// `"bid"`, `"receipt"` or `"both"`.
    pub purpose: String,
    /// Unpadded base64url Ed25519 public key (32 bytes).
    pub pubkey_b64: String,
    /// First timestamp at which the key is valid.
    #[serde(default)]
    pub not_before_ms: Option<u64>,
    /// Last timestamp at which the key is valid (inclusive).
    #[serde(default)]
    pub not_after_ms: Option<u64>,
    /// Timestamp at which the key was revoked (exclusive: invalid at `>= revoked_at_ms`).
    #[serde(default)]
    pub revoked_at_ms: Option<u64>,
    /// Timestamp at which the key was compromised; any value rejects the key.
    #[serde(default)]
    pub compromised_at_ms: Option<u64>,
    /// `"active"`, `"retired"` or `"compromised"`.
    #[serde(default)]
    pub status: String,
}

impl PublicKeyEntry {
    /// Check the key validity window against `ref_time_ms` (spec section 4).
    pub fn check_validity(&self, ref_time_ms: u64) -> Result<(), Error> {
        if self.status == "compromised" || self.compromised_at_ms.is_some() {
            return Err(Error::KeyNotUsable {
                kid: self.kid.clone(),
                reason: "is compromised".to_owned(),
            });
        }
        if let Some(not_before) = self.not_before_ms {
            if ref_time_ms < not_before {
                return Err(Error::KeyNotUsable {
                    kid: self.kid.clone(),
                    reason: format!(
                        "is not valid before {not_before} ms (reference time {ref_time_ms} ms)"
                    ),
                });
            }
        }
        if let Some(not_after) = self.not_after_ms {
            if ref_time_ms > not_after {
                return Err(Error::KeyNotUsable {
                    kid: self.kid.clone(),
                    reason: format!("expired at {not_after} ms (reference time {ref_time_ms} ms)"),
                });
            }
        }
        if let Some(revoked) = self.revoked_at_ms {
            if ref_time_ms >= revoked {
                return Err(Error::KeyNotUsable {
                    kid: self.kid.clone(),
                    reason: format!(
                        "was revoked at {revoked} ms (reference time {ref_time_ms} ms)"
                    ),
                });
            }
        }
        Ok(())
    }

    /// Whether this key's purpose allows verifying the requested kind of object.
    pub fn allows(&self, purpose: KeyPurpose) -> bool {
        matches!(
            (self.purpose.as_str(), purpose),
            ("both", _) | ("receipt", KeyPurpose::Receipt) | ("bid", KeyPurpose::Bid)
        )
    }

    /// Decode `pubkey_b64` strictly and build an Ed25519 verifying key.
    pub fn verifying_key(&self) -> Result<VerifyingKey, Error> {
        let raw = base64url::decode_strict(&self.pubkey_b64)?;
        verifying_key_from_raw(&self.kid, &raw)
    }
}

pub(crate) fn verifying_key_from_raw(kid: &str, raw: &[u8]) -> Result<VerifyingKey, Error> {
    let bytes: [u8; 32] = raw.try_into().map_err(|_| Error::InvalidKeyLength {
        kid: kid.to_owned(),
        len: raw.len(),
    })?;
    VerifyingKey::from_bytes(&bytes).map_err(|e| Error::InvalidPublicKey {
        kid: kid.to_owned(),
        reason: e.to_string(),
    })
}

/// A set of public keys, looked up by `kid`.
#[derive(Debug, Clone, Default)]
pub struct KeyRing {
    entries: Vec<PublicKeyEntry>,
}

impl KeyRing {
    /// Build a key ring from parsed entries.
    pub fn new(entries: Vec<PublicKeyEntry>) -> Self {
        Self { entries }
    }

    /// Parse a key ring from either `{"keys":[...]}` (the well-known document)
    /// or a bare `[...]` array of `PublicKeyEntry`.
    pub fn from_json_str(text: &str) -> Result<Self, Error> {
        #[derive(Deserialize)]
        struct Wrapped {
            keys: Vec<PublicKeyEntry>,
        }

        let value: serde_json::Value =
            serde_json::from_str(text).map_err(|e| Error::Json(e.to_string()))?;
        let entries = match value {
            serde_json::Value::Object(mut map) => {
                let keys = map
                    .remove("keys")
                    .ok_or_else(|| Error::Json("expected a {\"keys\": [...]} object".to_owned()))?;
                serde_json::from_value::<Vec<PublicKeyEntry>>(keys)
                    .map_err(|e| Error::Json(e.to_string()))?
            }
            serde_json::Value::Array(items) => {
                serde_json::from_value::<Vec<PublicKeyEntry>>(serde_json::Value::Array(items))
                    .map_err(|e| Error::Json(e.to_string()))?
            }
            _ => {
                // Try the wrapped shape first for a clearer error message.
                let wrapped: Wrapped =
                    serde_json::from_str(text).map_err(|e| Error::Json(e.to_string()))?;
                wrapped.keys
            }
        };
        Ok(Self::new(entries))
    }

    /// Build a key ring with one raw base64url Ed25519 key usable for both bids
    /// and receipts, with no validity window (useful for fixtures and tests).
    pub fn from_raw(kid: &str, pubkey_b64: &str) -> Result<Self, Error> {
        Ok(Self::new(vec![PublicKeyEntry {
            kid: kid.to_owned(),
            purpose: "both".to_owned(),
            pubkey_b64: pubkey_b64.to_owned(),
            not_before_ms: Some(0),
            not_after_ms: None,
            revoked_at_ms: None,
            compromised_at_ms: None,
            status: "active".to_owned(),
        }]))
    }

    /// The entries in this key ring.
    pub fn entries(&self) -> &[PublicKeyEntry] {
        &self.entries
    }

    /// Find the first entry with this `kid`.
    pub fn get(&self, kid: &str) -> Option<&PublicKeyEntry> {
        self.entries.iter().find(|entry| entry.kid == kid)
    }

    /// Resolve a verifying key for `kid`, checking purpose and validity window.
    pub fn verifying_key_for(
        &self,
        kid: &str,
        purpose: KeyPurpose,
        ref_time_ms: u64,
    ) -> Result<VerifyingKey, Error> {
        let entry = self
            .entries
            .iter()
            .find(|entry| entry.kid == kid)
            .ok_or_else(|| Error::UnknownKey(kid.to_owned()))?;
        if !entry.allows(purpose) {
            return Err(Error::KeyNotUsable {
                kid: entry.kid.clone(),
                reason: format!("purpose {:?} does not allow {:?}", entry.purpose, purpose),
            });
        }
        entry.check_validity(ref_time_ms)?;
        entry.verifying_key()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::base64url::encode_unpadded;

    fn entry() -> PublicKeyEntry {
        PublicKeyEntry {
            kid: "k1".to_owned(),
            purpose: "receipt".to_owned(),
            pubkey_b64: encode_unpadded(&[1u8; 32]),
            not_before_ms: Some(100),
            not_after_ms: Some(200),
            revoked_at_ms: None,
            compromised_at_ms: None,
            status: "active".to_owned(),
        }
    }

    #[test]
    fn validity_window_edges() {
        let e = entry();
        assert!(e.check_validity(99).is_err());
        assert!(e.check_validity(100).is_ok());
        assert!(e.check_validity(200).is_ok());
        assert!(e.check_validity(201).is_err());

        let mut revoked = e.clone();
        revoked.revoked_at_ms = Some(150);
        assert!(revoked.check_validity(149).is_ok());
        assert!(revoked.check_validity(150).is_err());

        let mut compromised = e.clone();
        compromised.compromised_at_ms = Some(1000);
        assert!(compromised.check_validity(100).is_err());

        let mut status = e.clone();
        status.status = "compromised".to_owned();
        assert!(status.check_validity(100).is_err());
    }

    #[test]
    fn parses_both_key_document_shapes() {
        let e = entry();
        let wrapped = serde_json::json!({ "keys": [e] });
        let ring = KeyRing::from_json_str(&wrapped.to_string()).unwrap();
        assert_eq!(ring.entries().len(), 1);
        assert_eq!(ring.get("k1").unwrap().kid, "k1");
        let bare = serde_json::json!([e]);
        let ring2 = KeyRing::from_json_str(&bare.to_string()).unwrap();
        assert_eq!(ring2.entries().len(), 1);
    }

    #[test]
    fn rejects_bad_key_length_and_purpose() {
        let ring = KeyRing::from_raw("k1", &encode_unpadded(&[1u8; 31])).unwrap();
        assert!(matches!(
            ring.verifying_key_for("k1", KeyPurpose::Receipt, 0),
            Err(Error::InvalidKeyLength { len: 31, .. })
        ));
        let e = entry();
        assert!(!e.allows(KeyPurpose::Bid));
        assert!(e.allows(KeyPurpose::Receipt));
    }
}
