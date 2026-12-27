//! Rust client and offline Ed25519 receipt verifier for
//! [Malibu Exchange](https://exchange.malibu.tech).
//!
//! # Offline verifier (default, no `reqwest`)
//!
//! - [`receipt::verify_receipt_bundle`] verifies `ce-receipt-core/v1`,
//!   `ce-receipt-buyer/v1` and `ce-receipt-provider/v1` envelopes, the
//!   `core_sha256` binding, split/display arithmetic and role isolation.
//! - [`receipt::verify_adjustment`] / [`receipt::verify_adjustments`] verify
//!   `ce-receipt-adjustment/v1` envelopes.
//! - [`bid::verify_signed_bid`] verifies embedded `ce-bid/v1` bids.
//! - [`keys::KeyRing`] resolves keys by `kid` and checks key validity windows.
//! - [`base64url::decode_strict`] enforces strict unpadded base64url.
//! - [`jcs::parse_canonical_object`] enforces canonical JCS.
//!
//! # Optional async client (`client` feature)
//!
//! Enable `features = ["client"]` to use [`client::Client`] for
//! `/v1/exchange/public-keys`, `/v1/exchange/.well-known/keys.json`,
//! `/v1/exchange/markets`, `/v1/chat/completions` (including SSE streaming)
//! and `/v1/messages` (Anthropic-compatible, including SSE streaming), with
//! `X-CE-Pin-Offer` and `X-CE-Free-Only` request headers.
//!
//! # Command-line verifier
//!
//! The `malibu-verify-receipt` binary reads a receipt bundle JSON and a key
//! document and verifies the bundle offline. See `README.md`.

#![forbid(unsafe_code)]

pub mod api;
pub mod base64url;
pub mod bid;
#[cfg(feature = "client")]
pub mod client;
pub mod envelope;
mod error;
pub mod jcs;
pub mod keys;
pub mod receipt;
pub mod sse;

pub use api::{
    AnthropicMessage, AnthropicMessagesResponse, ChatChoice, ChatChunkChoice, ChatCompletionChunk,
    ChatCompletionRequest, ChatCompletionResponse, ChatMessage, ChatResponseMessage,
    ExchangeOptions, MarketSummary, MessagesRequest, PublicKeysResponse, SessionOptions,
};
pub use bid::{verify_signed_bid, verify_signed_bid_str, BidSigning, BidV1, VerifiedBid};
pub use envelope::{verify_detached_envelope, DetachedEnvelope, VerifiedEnvelope};
pub use error::Error;
pub use keys::{KeyPurpose, KeyRing, PublicKeyEntry};
pub use receipt::{
    sha256_hex, verify_adjustment, verify_adjustments, verify_receipt_bundle, BuyerPrice,
    ReceiptAdjustmentV1, ReceiptAnswerChecks, ReceiptBundle, ReceiptBuyerV1, ReceiptCharge,
    ReceiptCoreV1, ReceiptProviderV1, ReceiptService, ReceiptSplit, ReceiptUsage,
    VerifiedAdjustment, VerifiedReceipt, ADJUSTMENT_SCHEMA, BUYER_SCHEMA, CORE_SCHEMA,
    PROVIDER_SCHEMA,
};
pub use sse::{SseDecoder, SseEvent};
