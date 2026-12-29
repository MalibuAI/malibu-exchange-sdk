#!/usr/bin/env bash
# Malibu Exchange helper for coding agents and Claude Code slash commands.
#
# Zero npm dependencies: uses bash, curl and Node.js 20+ (JSON encoding and
# offline receipt verification).
#
# SECURITY: the API key is read from MALIBU_API_KEY and passed to curl only
# through `curl -K -` on stdin as an Authorization header, so it never appears
# in process argv or in printed output.
set -euo pipefail

BASE_URL="${MALIBU_BASE_URL:-https://exchange.malibu.tech}"
BASE_URL="${BASE_URL%/}"
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
VERIFIER="$SCRIPT_DIR/verify-receipt.mjs"

usage() {
  cat <<'EOF'
Malibu Exchange helper

Usage: malibu.sh <command> [args]

Public (no API key needed):
  models                          GET /v1/models
  markets                         GET /v1/exchange/markets
  offers [model]                  GET /v1/exchange/offers[?model=<model>]
  promotions                      GET /v1/exchange/promotions
  demand                          GET /v1/exchange/standing-demand
  keys                            GET /v1/exchange/.well-known/keys.json
  verification <offer_id>         GET /v1/exchange/offers/{offer_id}/verification
  verify <bundle.json> [--keys <keys.json>]
                                  Verify a receipt bundle offline (public keys
                                  are fetched when --keys is omitted)

With MALIBU_API_KEY (sent only through `curl -K -` stdin):
  free <model> <prompt...>        POST /v1/chat/completions with X-CE-Free-Only: true
  receipt <job_id | bundle.json> [--keys <keys.json>]
                                  Fetch a receipt by job id (or read a local
                                  bundle) and verify it offline

Environment:
  MALIBU_API_KEY    Buyer API key (optional for public endpoints)
  MALIBU_BASE_URL   Exchange base URL (default: https://exchange.malibu.tech)

Exit codes: 0 success, 1 upstream/verification failure, 2 usage error.
EOF
}

die() {
  printf 'malibu.sh: %s\n' "$*" >&2
  exit 2
}

url_escape() {
  node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$1"
}

require_api_key() {
  [ -n "${MALIBU_API_KEY:-}" ] || die "MALIBU_API_KEY is not set (required for this command)"
  case "$MALIBU_API_KEY" in
    *'"'* | *\\* | *$'\n'* | *$'\r'*)
      die "MALIBU_API_KEY contains characters that cannot be passed in a curl config value"
      ;;
  esac
}

# Public request: no credentials are sent.
public_curl() {
  curl -sS --fail-with-body -H 'Accept: application/json' "$@"
}

# Authenticated request: the bearer token travels only through `curl -K -`
# stdin, never in argv.
auth_curl() {
  require_api_key
  printf 'header = "Authorization: Bearer %s"\n' "$MALIBU_API_KEY" |
    curl -sS --fail-with-body -K - -H 'Accept: application/json' "$@"
}

fetch_keys() {
  local out="$1"
  if ! public_curl -o "$out" "$BASE_URL/v1/exchange/.well-known/keys.json"; then
    cat "$out" 2>/dev/null || true
    exit 1
  fi
}

verify_bundle() {
  local bundle="$1" keys_path="${2:-}"
  local tmpdir=""
  if [ -z "$keys_path" ]; then
    tmpdir="$(mktemp -d)"
    trap 'rm -rf "$tmpdir"' EXIT
    keys_path="$tmpdir/keys.json"
    fetch_keys "$keys_path"
  fi
  node "$VERIFIER" "$bundle" --keys "$keys_path"
}

[ $# -gt 0 ] || {
  usage
  exit 2
}

cmd="$1"
shift

case "$cmd" in
  -h | --help | help)
    usage
    ;;
  models)
    [ $# -eq 0 ] || die "models takes no arguments"
    public_curl "$BASE_URL/v1/models"
    ;;
  markets)
    [ $# -eq 0 ] || die "markets takes no arguments"
    public_curl "$BASE_URL/v1/exchange/markets"
    ;;
  offers)
    [ $# -le 1 ] || die "usage: offers [model]"
    if [ $# -eq 1 ]; then
      public_curl -G --data-urlencode "model=$1" "$BASE_URL/v1/exchange/offers"
    else
      public_curl "$BASE_URL/v1/exchange/offers"
    fi
    ;;
  promotions)
    [ $# -eq 0 ] || die "promotions takes no arguments"
    public_curl "$BASE_URL/v1/exchange/promotions"
    ;;
  demand)
    [ $# -eq 0 ] || die "demand takes no arguments"
    public_curl "$BASE_URL/v1/exchange/standing-demand"
    ;;
  keys)
    [ $# -eq 0 ] || die "keys takes no arguments"
    public_curl "$BASE_URL/v1/exchange/.well-known/keys.json"
    ;;
  verification)
    [ $# -eq 1 ] || die "usage: verification <offer_id>"
    public_curl "$BASE_URL/v1/exchange/offers/$(url_escape "$1")/verification"
    ;;
  verify)
    [ $# -ge 1 ] || die "usage: verify <bundle.json> [--keys <keys.json>]"
    bundle="$1"
    shift
    keys_path=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --keys)
          [ $# -ge 2 ] || die "missing value for --keys"
          keys_path="$2"
          shift 2
          ;;
        *)
          die "unexpected argument: $1"
          ;;
      esac
    done
    [ -f "$bundle" ] || die "bundle file not found: $bundle"
    verify_bundle "$bundle" "$keys_path"
    ;;
  free)
    [ $# -ge 2 ] || die "usage: free <model> <prompt...>"
    model="$1"
    shift
    prompt="$*"
    require_api_key
    payload="$(node -e '
      const [model, prompt] = process.argv.slice(1);
      process.stdout.write(JSON.stringify({
        model,
        messages: [{ role: "user", content: prompt }],
        max_tokens: 128,
        stream: false
      }));
    ' "$model" "$prompt")"
    auth_curl \
      -H 'Content-Type: application/json' \
      -H 'X-CE-Free-Only: true' \
      --data-binary "$payload" \
      "$BASE_URL/v1/chat/completions"
    ;;
  receipt)
    [ $# -ge 1 ] || die "usage: receipt <job_id | bundle.json> [--keys <keys.json>]"
    target="$1"
    shift
    keys_path=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --keys)
          [ $# -ge 2 ] || die "missing value for --keys"
          keys_path="$2"
          shift 2
          ;;
        *)
          die "unexpected argument: $1"
          ;;
      esac
    done
    if [ -f "$target" ]; then
      verify_bundle "$target" "$keys_path"
    else
      require_api_key
      tmpdir="$(mktemp -d)"
      trap 'rm -rf "$tmpdir"' EXIT
      bundle="$tmpdir/bundle.json"
      if ! auth_curl -o "$bundle" "$BASE_URL/v1/exchange/receipts/$(url_escape "$target")"; then
        cat "$bundle" 2>/dev/null || true
        exit 1
      fi
      if [ -z "$keys_path" ]; then
        keys_path="$tmpdir/keys.json"
        fetch_keys "$keys_path"
      fi
      node "$VERIFIER" "$bundle" --keys "$keys_path"
    fi
    ;;
  *)
    die "unknown command: $cmd (run with --help for usage)"
    ;;
esac
