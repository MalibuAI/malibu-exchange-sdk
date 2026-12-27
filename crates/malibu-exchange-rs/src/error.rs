use thiserror::Error;

/// Errors returned by the verifier, the canonical JSON checks and the HTTP client.
#[derive(Debug, Error)]
pub enum Error {
    /// Strict unpadded base64url decoding failed.
    #[error("invalid base64url: {0}")]
    Base64Url(String),

    /// JSON parsing failed.
    #[error("invalid JSON: {0}")]
    Json(String),

    /// The signed payload is not valid UTF-8.
    #[error("signed payload is not valid UTF-8")]
    InvalidUtf8,

    /// A signed payload or bid must be a JSON object.
    #[error("signed payload must be a JSON object")]
    NotAnObject,

    /// `exchange_sig` is forbidden inside signed payloads.
    #[error("exchange_sig is forbidden inside the signed payload")]
    ForbiddenExchangeSig,

    /// The parsed payload does not re-serialize to the exact bytes that were signed.
    #[error("signed payload is not canonical JCS: {0}")]
    NonCanonicalJcs(String),

    /// Only non-negative integers up to 2^53 - 1 are valid in canonical JCS payloads.
    #[error("unsafe JSON number in signed payload: {0}")]
    UnsafeNumber(String),

    /// The envelope schema is not the one expected.
    #[error("schema mismatch: expected {expected}, got {actual}")]
    SchemaMismatch {
        /// Schema the verifier expected.
        expected: String,
        /// Schema found in the envelope.
        actual: String,
    },

    /// The detached envelope is structurally invalid.
    #[error("invalid envelope: {0}")]
    InvalidEnvelope(String),

    /// The key id is not present in the key ring.
    #[error("unknown key id: {0}")]
    UnknownKey(String),

    /// The key exists but cannot be used for this purpose or at this time.
    #[error("key {kid} {reason}")]
    KeyNotUsable {
        /// Key id.
        kid: String,
        /// Why the key was rejected.
        reason: String,
    },

    /// A raw Ed25519 public key is not 32 bytes long.
    #[error("key {kid} must be 32 bytes, got {len}")]
    InvalidKeyLength {
        /// Key id.
        kid: String,
        /// Actual byte length.
        len: usize,
    },

    /// The public key bytes are not a valid Ed25519 point.
    #[error("invalid public key {kid}: {reason}")]
    InvalidPublicKey {
        /// Key id.
        kid: String,
        /// Underlying error.
        reason: String,
    },

    /// Ed25519 verification failed.
    #[error("signature verification failed for {schema} with {kid}")]
    BadSignature {
        /// Envelope schema.
        schema: String,
        /// Key id.
        kid: String,
    },

    /// A typed payload could not be decoded from the signed JSON.
    #[error("invalid signed payload: {0}")]
    InvalidPayload(String),

    /// A receipt bundle did not include `provider_env`.
    #[error("receipt bundle is missing provider_env")]
    MissingProviderEnvelope,

    /// `buyer.core_sha256` or `provider.core_sha256` did not match the core bytes.
    #[error("core_sha256 binding mismatch: {0}")]
    CoreShaMismatch(String),

    /// Category sums, totals or authorized amount checks failed.
    #[error("arithmetic check failed: {0}")]
    ArithmeticCheck(String),

    /// A role-isolation rule was violated.
    #[error("role isolation violated: {0}")]
    RoleIsolation(String),

    /// A bid is missing its embedded `signing` object or a field is malformed.
    #[error("invalid bid: {0}")]
    InvalidBid(String),

    /// Transport-level failure from the optional HTTP client.
    #[error("HTTP error: {0}")]
    Http(String),

    /// Non-2xx response from the exchange API.
    #[error("API error {status}: {message}")]
    Api {
        /// HTTP status code.
        status: u16,
        /// Machine-readable error code when the body carried one.
        code: Option<String>,
        /// Human-readable error message.
        message: String,
        /// Raw response body.
        body: String,
    },

    /// I/O failure (files, stdin/stdout in the CLI).
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}
