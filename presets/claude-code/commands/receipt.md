---
description: Fetch a Malibu Exchange receipt by job id (or verify a local bundle) offline with Ed25519
argument-hint: "<job_id | path/to/bundle.json> [--keys path/to/keys.json]"
allowed-tools: Bash(bash ~/.claude/skills/malibu-exchange/scripts/malibu.sh:*)
---

!`bash ~/.claude/skills/malibu-exchange/scripts/malibu.sh receipt $ARGUMENTS`

Interpret the JSON result above for the user:

- `"valid": true` means the three detached envelopes (`ce-receipt-core/v1`, `ce-receipt-buyer/v1`, `ce-receipt-provider/v1`) verified offline: strict base64url, canonical JCS, Ed25519 signatures, key validity windows, `core_sha256` binding, split/display arithmetic and role isolation. Report `job_id`, `model_id`, `offer_id`, `provider_slug`, token counts, `buyer_debit_nanos` and `core_sha256`.
- `"valid": false` means verification failed: state the `code` and `error` fields verbatim and do not describe the receipt as valid.
- If the helper printed usage or an error (for example `MALIBU_API_KEY is not set` or `HTTP 404`), show the correct invocation: `/receipt <job_id>` requires `MALIBU_API_KEY`; a local bundle works with `/receipt ./bundle.json --keys ./keys.json` (or without `--keys` to fetch the public key ring).

Never print or echo `MALIBU_API_KEY`.
