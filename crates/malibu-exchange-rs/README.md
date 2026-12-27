# malibu-exchange-rs

Rust client and offline Ed25519 receipt verifier for [Malibu Exchange](https://exchange.malibu.tech).

- **Offline verifier (default features, no `reqwest`)** — verifies `ce-bid/v1` bids, `ce-receipt-core/v1`, `ce-receipt-buyer/v1`, `ce-receipt-provider/v1` and `ce-receipt-adjustment/v1` envelopes following [`spec/receipt-verification.md`](../../spec/receipt-verification.md).
- **Optional async client (`client` feature)** — `reqwest`-based client for public keys, markets, OpenAI-compatible `/v1/chat/completions` (including SSE streaming and the Anthropic-style `/v1/messages`) with `X-CE-Pin-Offer` and `X-CE-Free-Only` headers.
- **CLI** — `malibu-verify-receipt` verifies a receipt bundle JSON offline.

## What the verifier enforces

1. Strict unpadded base64url (RFC 4648 §5): rejects `=`, characters outside `[A-Za-z0-9_-]`, `len % 4 == 1`, and non-canonical trailing bits. Public keys must decode to 32 bytes, signatures to 64 bytes.
2. Signature checked **before** parsing JSON, over `schema + "\n" || raw_jcs_bytes` (Ed25519, strict verification). Embedded `ce-bid/v1` bids are verified over `"ce-bid/v1\n" || canonical_jcs(without signing)`.
3. Canonical JCS: object root, no `exchange_sig` inside the signed payload, safe non-negative integers `0..=2^53-1`, UTF-16 code-unit key order, and a byte-for-byte roundtrip.
4. Key validity windows: `status == "compromised"` or `compromised_at_ms != null` reject the key; `not_before_ms` (inclusive), `not_after_ms` (inclusive) and `revoked_at_ms` (invalid at `>=`) are checked against a caller-supplied `ref_time_ms`. `purpose` is checked too (`receipt`, `bid` or `both`).
5. Receipt bundle binding and arithmetic: `core_sha256` for buyer and provider, supplier split sum, buyer display sum plus rounding equals `total_nanos == buyer_debit_nanos`, `total_nanos <= authorized_nanos`, and role isolation (core omits `buyer_account_id` and `tag`; buyer omits `upstream_offer_id`, `sub_provider_slug` and `upstream_fee_bps_included`).

## Offline verification example

```rust
use malibu_exchange_rs::{verify_receipt_bundle, KeyRing, ReceiptBundle};

fn verify(keys_json: &str, bundle_json: &str, ref_time_ms: u64) -> Result<(), Box<dyn std::error::Error>> {
    // Accepts {"keys":[PublicKeyEntry...]}, a bare [...], or
    // KeyRing::from_raw(kid, pubkey_b64) for a single raw key.
    let ring = KeyRing::from_json_str(keys_json)?;
    let bundle: ReceiptBundle = serde_json::from_str(bundle_json)?;
    let verified = verify_receipt_bundle(&ring, &bundle, ref_time_ms)?;
    println!(
        "valid job={} debit={} nanos",
        verified.core.job_id, verified.buyer.buyer_price.total_nanos
    );
    Ok(())
}
```

Bids and adjustments:

```rust
use malibu_exchange_rs::{verify_adjustment, verify_signed_bid, DetachedEnvelope, KeyRing};

fn verify_bid_and_adjustment(
    ring: &KeyRing,
    bid: &serde_json::Value,
    adjustment: &DetachedEnvelope,
) -> Result<(), malibu_exchange_rs::Error> {
    let _bid = verify_signed_bid(ring, bid, 0)?;
    let _adj = verify_adjustment(ring, adjustment, 0)?;
    Ok(())
}
```

`KeyRing::from_raw(kid, pubkey_b64)` creates a single-key ring without a validity window, handy for fixtures like `vectors/receipt-v1.json`.

## Optional HTTP client (`client` feature)

```toml
[dependencies]
malibu-exchange-rs = { path = "crates/malibu-exchange-rs", features = ["client"] }
tokio = { version = "1", features = ["macros", "rt-multi-thread"] }
```

```rust,no_run
use malibu_exchange_rs::client::{Client, RequestOptions};
use malibu_exchange_rs::{ChatCompletionRequest, ChatMessage, ExchangeOptions, MessagesRequest, AnthropicMessage};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let client = Client::new(std::env::var("MALIBU_API_KEY")?);

    // Public market summaries do not need a key.
    let markets = Client::anonymous().markets().await?;
    println!("{} models", markets.len());

    // Public keys: GET /v1/exchange/public-keys, falling back to the
    // spec-documented /.well-known/keys.json when that path answers 404.
    let keys = client.public_keys().await?;

    // Chat completions with X-CE-Pin-Offer / X-CE-Free-Only headers.
    let opts = RequestOptions::default()
        .pin_offer("acme-gpu:deepseek-v4.1-flash-1214")
        .free_only(true);
    let request = ChatCompletionRequest::new(
        "deepseek-v4.1-flash-1214",
        vec![ChatMessage::system("Be terse."), ChatMessage::user("Say hi")],
    )
    .max_tokens(64)
    .exchange(ExchangeOptions::default().conversation_id("conv-1"));
    let (meta, response) = client.chat_completion_with_meta(&request, Some(&opts)).await?;
    println!("job={:?} text={:?}", meta.job_id, response.choices[0].message.text());

    // Streaming chat completions (SSE). `X-CE-Free-Only: true` is also a
    // first-class header here; the same option works on the messages API.
    let mut stream = client.chat_completion_stream(&request.clone().stream(true)).await?;
    while let Some(event) = stream.next_event().await? {
        if event.is_done() { break; }
        let chunk: malibu_exchange_rs::ChatCompletionChunk = event.json()?;
        if let Some(delta) = chunk.choices.first() {
            print!("{}", delta.delta.get("content").and_then(|v| v.as_str()).unwrap_or(""));
        }
    }

    // Anthropic-compatible Messages API.
    let messages = MessagesRequest::new(
        "deepseek-v4.1-flash-1214",
        64,
        vec![AnthropicMessage::user("hola")],
    )
    .system("You are terse.");
    let reply = client.messages(&messages).await?;
    println!("{}", reply.text());
    Ok(())
}
```

Request headers supported through `RequestOptions` (client defaults can be set with `Client::with_default_options` and merged/overridden per call):

| Option | Header |
| --- | --- |
| `pin_offer` | `X-CE-Pin-Offer` |
| `free_only` | `X-CE-Free-Only: true` / `false` |
| `tag` | `X-CE-Tag` |
| `idempotency_key` | `Idempotency-Key` |
| `payment` | `X-PAYMENT` |
| `explain(true)` | `X-CE-Explain: true` |
| `anthropic_version` | `anthropic-version` (default `2023-06-01` on `/v1/messages`) |
| `anthropic_beta` | `anthropic-beta` |

Response headers (`X-CE-Job-Id`, `X-CE-Buyer-Limit-Nanos`, `X-CE-Effective-Max-Tokens`, `X-CE-Remaining-Balance-Nanos`, `X-CE-Ignored-Fields`) are exposed through `ResponseMeta` on `*_with_meta` results and `SseStream::meta()`.

Non-2xx responses become `Error::Api { status, code, message, body }`.

## CLI: `malibu-verify-receipt`

```text
malibu-verify-receipt --keys <keys-file> [--bundle <bundle-file>|-] [--ref-time-ms <ms>]

Reads a receipt bundle JSON ({core_env, buyer_env, provider_env}) and verifies it
offline against the Ed25519 exchange keys in <keys-file>. The bundle defaults to
stdin when --bundle is omitted or is "-".

<keys-file> may be:
  - the well-known key document: {"keys": [PublicKeyEntry, ...]}
  - a bare array of PublicKeyEntry objects
  - the golden-vector shape: {"exchange_kid": "...", "exchange_pub_b64": "..."}

Exit codes: 0 valid, 1 invalid receipt, 2 bad usage or I/O error.
```

`--ref-time-ms` defaults to the current Unix time in milliseconds.

Example from the repository root:

```bash
cargo run -p malibu-exchange-rs --bin malibu-verify-receipt -- \
  --keys keys.json --bundle bundle.json --ref-time-ms 0
# OK job_id=... buyer_debit_nanos=237300 core_sha256=...
```

## Tests

```bash
cargo test                    # offline verifier + CLI + golden vectors (no reqwest)
cargo test --all-features     # also builds and tests the HTTP client against a local mock server
cargo clippy --all-targets --all-features -- -D warnings
```

- `tests/vectors.rs` runs every bid, receipt and adjustment in `vectors/receipt-v1.json`, including the assertions from `vectors/verify_vectors.mjs`.
- `tests/negative.rs` covers tampered bytes/signatures, bad padding, non-canonical trailing bits, non-canonical JCS, unsafe numbers, `exchange_sig` inside payloads, expired/compromised/revoked keys, `core_sha256` mismatches, split/display arithmetic, role isolation and bid tampering.
- `tests/cli.rs` exercises the binary (files, stdin, tampered bundle, expired key).
- `tests/client.rs` runs the HTTP client against a local mock server (headers, bodies, SSE chunk boundaries, error mapping). `live_public_endpoints` is `#[ignore]`d; run it explicitly with `--ignored` to hit production.

The crate never embeds API keys or private keys; tests use a fixed throwaway Ed25519 seed.

## License

MIT — see [LICENSE](../../LICENSE).
