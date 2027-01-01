# Contributing

Thanks for helping build the open-source ecosystem around Malibu Exchange (`https://exchange.malibu.tech`).

## Contributor Perk

Submit a solid pull request and get it merged, and we will give you a free `$29` Malibu Unlimited Plan. After your PR merges, share your GitHub handle in our Discord so we can activate it.

## Claiming an Issue

1. Check that nobody else has an open claim on the issue, then comment on it to claim it.
2. Within 3 days of your comment (7 days for a `good first issue`), open a draft pull request that links the issue. It doesn't need to be finished.
3. If there is no draft pull request by then, the issue is open again and anyone can claim it.

You can have up to 3 open claims at a time. A draft pull request still counts as an open claim. Marking it ready for review frees up that slot.

## Getting Started

1. Pick an open issue (look for `good first issue`) and [claim it](#claiming-an-issue), or open an issue first if you want to propose something larger.
2. Verify the golden test vectors locally:
   ```bash
   node vectors/verify_vectors.mjs
   ```
3. Any SDK or offline receipt verifier must pass all checks in `vectors/receipt-v1.json`, including strict unpadded base64url decoding, JCS canonicalization checks, SHA-256 `core_sha256` binding, and Ed25519 verification.
4. Keep pull requests small and focused. Never commit API keys, private keys, or live tokens in tests or fixtures.
5. By contributing, you agree that your contributions are licensed under the MIT License in [LICENSE](./LICENSE).
