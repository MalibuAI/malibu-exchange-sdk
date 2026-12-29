---
description: Query Malibu Exchange public markets, offers, models, promotions and standing demand; test the free-tier model
argument-hint: "models | markets | offers [model] | promotions | demand | keys | verification <offer_id> | free <model> <prompt...>"
allowed-tools: Bash(bash ~/.claude/skills/malibu-exchange/scripts/malibu.sh:*)
---

!`bash ~/.claude/skills/malibu-exchange/scripts/malibu.sh $ARGUMENTS`

The Malibu Exchange helper above returned JSON (or a usage or error message).

Summarise the result for the user in a few lines:

- for `models`, list the model ids;
- for `markets` or `offers`, report the model ids, provider/`offer_id` values, prices, `is_free` flags and measured latency/speed fields present in the output;
- for `promotions`, report the promo id and remaining free requests/quota fields present in the output;
- for `free`, answer with the assistant message content and the usage numbers;
- do not invent values that are not in the output, and do not hardcode quotas or offer ids;
- if the helper printed usage or an error (for example `MALIBU_API_KEY is not set` or `HTTP 429`), show the user the correct invocation or explain the error briefly.

Never print or ask for API keys in plain text.
