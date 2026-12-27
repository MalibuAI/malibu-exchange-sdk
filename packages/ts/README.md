# malibu-exchange-sdk (TypeScript)

Typed TypeScript/Node.js SDK and **offline Ed25519 receipt verifier** for [Malibu Exchange](https://exchange.malibu.tech).

- Zero heavy runtime dependencies: Node.js 20+ built-ins (`node:crypto`, global `fetch`, `TextDecoder`).
- Offline verifier: bids (`ce-bid/v1`), receipt bundles (`ce-receipt-core/v1`, `ce-receipt-buyer/v1`, `ce-receipt-provider/v1`) and adjustments (`ce-receipt-adjustment/v1`) per [`spec/receipt-verification.md`](../../spec/receipt-verification.md).
- HTTP helpers for `GET /v1/exchange/public-keys` (with `.well-known/keys.json` fallback), `GET /v1/exchange/markets`, `POST /v1/chat/completions` and `POST /v1/messages` (Anthropic-compatible), with `X-CE-Free-Only`, `X-CE-Pin-Offer`, `X-CE-Tag`, `Idempotency-Key`, `X-PAYMENT`, `X-CE-Explain`, `anthropic-version`/`anthropic-beta` and SSE streaming.

## Quickstart (10 lines)

```ts
import { MalibuClient, verifyReceiptBundle } from "malibu-exchange-sdk";

const client = new MalibuClient({ apiKey: "<YOUR_MALIBU_API_KEY>" }); // or process.env.MALIBU_API_KEY
const { body } = await client.chatCompletion(
  { model: "deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "ping" }] },
  { freeOnly: true },
);
const ring = await client.keyRing();
console.log(body.choices[0]?.message?.content, ring.entries().length);
// Offline: verifyReceiptBundle(ring, receiptBundle, Date.now());
```

## Install / build in this repository

```bash
cd packages/ts
npm ci
npm run build   # emits dist/ (ESM + .d.ts)
npm test        # builds, then runs vectors, negative and mock-server client tests
```

The package is not published to npm; consume `packages/ts/dist/index.js` from a workspace or link it locally (`npm link`).

## Offline receipt verification

```ts
import { KeyRing, verifyReceiptBundle, verifyAdjustments, verifySignedBid } from "malibu-exchange-sdk";

const ring = new KeyRing(await client.publicKeys()); // or KeyRing.fromJson(keysJson)
const receipt = verifyReceiptBundle(ring, receiptBundle, Date.now()); // ref_time_ms
const adjustments = verifyAdjustments(ring, adjustmentEnvelopes, Date.now());
const bid = verifySignedBid(providerRing, bidJson, Date.now());
```

`verifyReceiptBundle` verifies the three detached envelopes, `buyer`/`provider` `core_sha256` binding, split/display/total/buyer-debit arithmetic, `total <= authorized`, and role isolation. Key validity windows (`not_before_ms`, `not_after_ms`, `revoked_at_ms`, `compromised_at_ms`, `status == "compromised"`) and key purposes are enforced by `KeyRing`.

All verifier failures are `MalibuError` instances with a machine-readable `code` (`base64url`, `json`, `utf8`, `not_object`, `forbidden_exchange_sig`, `non_canonical_jcs`, `unsafe_number`, `schema_mismatch`, `invalid_envelope`, `unknown_key`, `key_not_usable`, `invalid_key`, `bad_signature`, `invalid_payload`, `missing_provider_envelope`, `core_sha256_mismatch`, `arithmetic_check`, `role_isolation`, `invalid_bid`, `http`, `api`).

## Client

```ts
const client = new MalibuClient({
  apiKey: "<YOUR_MALIBU_API_KEY>", // optional; or read process.env.MALIBU_API_KEY
  baseUrl: "https://exchange.malibu.tech", // default
  defaultOptions: { freeOnly: true }, // overridable per call
});

const markets = await client.markets();
const keys = await client.publicKeys(); // falls back to .well-known/keys.json on 404
const { meta, body } = await client.chatCompletionWithMeta(request, { pinOffer: "provider:model-spot" });
const { meta: m2, events } = await client.chatCompletionStream(request);
for await (const chunk of events) console.log(chunk.choices[0]?.delta);

const reply = await client.messages(
  { model: "deepseek-v4.1-flash-1214", max_tokens: 256, messages: [{ role: "user", content: "hi" }] },
  { freeOnly: true, anthropicBeta: "prompt-caching-2024-07-31" },
);
const { events: anthro } = await client.messagesStream(messagesRequest);
```

Per-call `RequestOptions`: `pinOffer` (`X-CE-Pin-Offer`), `freeOnly` (`X-CE-Free-Only: true|false`), `tag` (`X-CE-Tag`), `idempotencyKey` (`Idempotency-Key`), `payment` (`X-PAYMENT`), `explain` (`X-CE-Explain: true`), `anthropicVersion`, `anthropicBeta`. Do not combine `pinOffer` with `freeOnly: true`.

`meta` exposes `X-CE-Job-Id`, `X-CE-Buyer-Limit-Nanos`, `X-CE-Effective-Max-Tokens`, `X-CE-Remaining-Balance-Nanos` and `X-CE-Ignored-Fields`. Non-2xx responses throw `ApiError` (`status`, `apiCode`, `body`).

Pass a custom `fetch` implementation in `ClientOptions.fetch` for proxies, retries or tests; it only needs `{ ok, status, headers.get, text, body }`.

## Notes

- Strict unpadded base64url, canonical JCS (UTF-16 key order, safe non-negative integers only, no lone surrogates) and role isolation match the Rust crate (`crates/malibu-exchange-rs`) and `vectors/verify_vectors.mjs`.
- `MessagesRequest.max_tokens` is required by the Anthropic-style endpoint.
- Bids verified with `verifySignedBid` use the `bid` key purpose; receipts and adjustments use `receipt`.
