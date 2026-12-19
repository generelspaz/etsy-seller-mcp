#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

set -a
if [[ -f "$ROOT/.env" ]]; then
  # shellcheck disable=SC1091
  source "$ROOT/.env"
fi
set +a

# Ignore unexpanded ${VAR} placeholders passed by MCP hosts
for var in \
  ETSY_API_KEY \
  ETSY_SHARED_SECRET \
  ETSY_REDIRECT_URI \
  ETSY_API_KEY_FILE \
  ETSY_SHARED_SECRET_FILE \
  ETSY_REDIRECT_URI_FILE \
  ETSY_SHOP_ID \
  ETSY_TOKEN_FILE
do
  val="${!var:-}"
  if [[ "$val" =~ ^\$\{[A-Z0-9_]+\}$ ]]; then
    unset "$var"
  fi
done

if [[ -z "${ETSY_API_KEY:-}" && -n "${ETSY_API_KEY_FILE:-}" && -f "$ETSY_API_KEY_FILE" ]]; then
  ETSY_API_KEY="$(tr -d '\r\n' < "$ETSY_API_KEY_FILE")"
  export ETSY_API_KEY
fi

if [[ -z "${ETSY_SHARED_SECRET:-}" && -n "${ETSY_SHARED_SECRET_FILE:-}" && -f "$ETSY_SHARED_SECRET_FILE" ]]; then
  ETSY_SHARED_SECRET="$(tr -d '\r\n' < "$ETSY_SHARED_SECRET_FILE")"
  export ETSY_SHARED_SECRET
fi

if [[ -z "${ETSY_REDIRECT_URI:-}" && -n "${ETSY_REDIRECT_URI_FILE:-}" && -f "$ETSY_REDIRECT_URI_FILE" ]]; then
  ETSY_REDIRECT_URI="$(tr -d '\r\n' < "$ETSY_REDIRECT_URI_FILE")"
  export ETSY_REDIRECT_URI
fi

exec "$@"
