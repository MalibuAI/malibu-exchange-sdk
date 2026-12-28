# Malibu Exchange Go SDK

Idiomatic, minimal Go module mirroring the Rust crate and the TypeScript/Python SDKs:

- **Offline Ed25519 verifier** (standard library only): detached envelopes (`ce-receipt-core/v1`, `ce-receipt-buyer/v1`, `ce-receipt-provider/v1`, `ce-receipt-adjustment/v1`) and embedded `ce-bid/v1` bids, implementing `spec/receipt-verification.md` and `spec/openapi.yaml`.
- **Stdlib-only HTTP client** (`net/http`) for `GET /v1/exchange/.well-known/keys.json`, `GET /v1/exchange/markets`, `POST /v1/chat/completions`, and `POST /v1/messages` (Anthropic-compatible), with `X-CE-Pin-Offer` / `X-CE-Free-Only` support.

Module path: `github.com/MalibuAI/malibu-exchange-sdk/packages/go` (package `malibuexchange`). Go 1.22+; no third-party dependencies.

## Offline verification

```go
package main

import (
	"fmt"
	"os"
	"time"

	malibuexchange "github.com/MalibuAI/malibu-exchange-sdk/packages/go"
)

func main() {
	keysJSON, err := os.ReadFile("keys.json") // GET /v1/exchange/.well-known/keys.json
	if err != nil {
		panic(err)
	}
	ring, err := malibuexchange.ParseKeyRing(keysJSON)
	if err != nil {
		panic(err)
	}

	bundleJSON, err := os.ReadFile("receipt-bundle.json") // {"core_env":...,"buyer_env":...,"provider_env":...}
	if err != nil {
		panic(err)
	}
	verified, err := malibuexchange.VerifyReceiptBundleJSON(ring, bundleJSON, time.Now().UnixMilli())
	if err != nil {
		// Failed verifications carry a machine-readable code (see codes below).
		fmt.Println("invalid receipt:", malibuexchange.ErrorCode(err), err)
		os.Exit(1)
	}
	fmt.Printf("valid receipt: %s buyer debit %d nanos\n", verified.Core.JobID, verified.Core.Charge.BuyerDebitNanos)
}
```

Typed helpers:

- `VerifyDetachedEnvelope(ring, envelope, expectedSchema, refTimeMS) (*VerifiedEnvelope, error)`
- `VerifyReceiptBundle(ring, receiptBundle, refTimeMS) (*VerifiedReceipt, error)`
- `VerifyReceiptBundleJSON(ring, bundleJSON, refTimeMS) (*VerifiedReceipt, error)`
- `VerifyAdjustment(ring, envelope, refTimeMS) (*VerifiedAdjustment, error)`
- `VerifyAdjustments(ring, envelopes, refTimeMS) ([]VerifiedAdjustment, error)`

The verifier enforces:

- strict unpadded RFC 4648 base64url decoding (rejects padding, invalid characters, `len % 4 == 1`, non-canonical trailing bits);
- canonical JCS validation (keys sorted by UTF-16 code units, safe non-negative integers `0..2^53-1`, no `exchange_sig`, no unpaired surrogates, byte-for-byte roundtrip);
- Ed25519 signature over `UTF8(schema + "\n") || raw_jcs_bytes` (or `"ce-bid/v1\n" || canonical_jcs_bytes` for embedded bids, with `signing` removed);
- key validity windows (`status`, `compromised_at_ms`, `not_before_ms`, `not_after_ms`, `revoked_at_ms`) and key `purpose`;
- receipt binding and arithmetic: `core_sha256` binding, split sum == `raw_supplier_nanos`, buyer display sum + rounding == `total_nanos` == `buyer_debit_nanos`, `total_nanos <= authorized_nanos`, and role isolation (no buyer fields in core, no upstream fields in buyer).

### Signed bids

```go
providerRing, err := malibuexchange.KeyRingFromRaw("prov-k1", providerPubkeyB64, "bid")
if err != nil {
	panic(err)
}
bid, err := malibuexchange.VerifySignedBid(providerRing, bidJSON, time.Now().UnixMilli())
if err != nil {
	panic(err)
}
fmt.Println(bid.Bid.OfferID, bid.Signing.Kid)
```

### Error codes

`malibuexchange.ErrorCode(err)` returns one of: `base64url`, `json`, `utf8`, `not_object`, `forbidden_exchange_sig`, `non_canonical_jcs`, `unsafe_number`, `schema_mismatch`, `invalid_envelope`, `unknown_key`, `key_not_usable`, `invalid_key`, `bad_signature`, `invalid_payload`, `missing_provider_envelope`, `core_sha256_mismatch`, `arithmetic_check`, `role_isolation`, `invalid_bid`.

## HTTP client

```go
client := malibuexchange.NewClient(os.Getenv("MALIBU_API_KEY")) // never hardcode keys

ctx := context.Background()
markets, err := client.Markets(ctx)
if err != nil {
	panic(err)
}
_ = markets

ring, err := client.KeyRing(ctx) // GET /v1/exchange/.well-known/keys.json
if err != nil {
	panic(err)
}
_ = ring

freeOnly := true
chat, err := client.ChatCompletion(ctx, malibuexchange.ChatCompletionRequest{
	Model:    "deepseek-v4.1-flash-1214",
	Messages: []malibuexchange.ChatMessage{{Role: "user", Content: "Hello"}},
}, &malibuexchange.RequestOptions{
	FreeOnly: &freeOnly,
	PinOffer: "", // optional offer id to pin with X-CE-Pin-Offer
})
if err != nil {
	panic(err)
}
fmt.Println(chat.Choices[0].Message.Content)
```

Methods:

| Method | Endpoint |
| --- | --- |
| `WellKnownKeys(ctx)` | `GET /v1/exchange/.well-known/keys.json` |
| `KeyRing(ctx)` | fetches and validates the live key ring |
| `Markets(ctx)` | `GET /v1/exchange/markets` |
| `ChatCompletion(ctx, req, opts)` | `POST /v1/chat/completions` |
| `Messages(ctx, req, opts)` | `POST /v1/messages` (sends `anthropic-version`, default `2023-06-01`) |

`RequestOptions` maps to request headers: `PinOffer` → `X-CE-Pin-Offer`, `FreeOnly` → `X-CE-Free-Only` (`"true"`/`"false"`; `nil` omits it), `Tag` → `X-CE-Tag`, `IdempotencyKey` → `Idempotency-Key`, `AnthropicVersion`/`AnthropicBeta` → `anthropic-version`/`anthropic-beta`. Request structs expose `Extra map[string]any` for additional documented fields (tools, tool_choice, temperature, response_format, …). `APIKey` is sent as `Authorization: Bearer` only when non-empty; non-2xx responses return `*APIError` with `StatusCode`, `APICode`, `Message` and raw `Body`.

## Tests

```bash
cd packages/go
go vet ./...
go test ./...
```

Tests run fully offline: every bid, receipt and adjustment in `vectors/receipt-v1.json`, negative tamper/expiry/JCS/role-isolation/arithmetic cases, and a local `httptest` server covering all client endpoints, headers and error decoding. No credentials are required.
