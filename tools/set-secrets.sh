#!/usr/bin/env bash
#
# Put the private inputs into the repository's GitHub Actions secrets.
#
# Every value is read from a local file and piped straight into `gh secret
# set`, so it never appears in a command line, in the shell history or in a
# transcript. Nothing is echoed — only the names of the secrets that were set.
#
# Usage:
#   tools/set-secrets.sh <owner/repo>
#
# It needs:
#   .env                          INDEED_EMAIL, INDEED_PASSWORD, OPENAI_API_KEY
#   private/application_answers.json
#   private/Alexander Anderson.pdf

set -euo pipefail

REPO="${1:-}"
if [ -z "$REPO" ]; then
  echo "usage: tools/set-secrets.sh <owner/repo>" >&2
  exit 2
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="$ROOT/.env"
ANSWERS="$ROOT/private/application_answers.json"
RESUME="$ROOT/private/Alexander Anderson.pdf"

# GitHub secrets hold 48 KB; stay comfortably under it.
CHUNK_SIZE=40000

fail() {
  echo "  MISSING: $1" >&2
  exit 1
}

read_env() {
  [ -f "$ENV_FILE" ] || fail "$ENV_FILE (copy .env.example to .env and fill it in)"
  sed -n "s/^$1=//p" "$ENV_FILE" | head -1
}

set_secret_from_file() {
  local name="$1" file="$2"
  gh secret set "$name" --repo "$REPO" < "$file" >/dev/null
  echo "  set $name"
}

set_secret_from_value() {
  local name="$1" value="$2"
  printf '%s' "$value" | gh secret set "$name" --repo "$REPO" >/dev/null
  echo "  set $name"
}

echo "Setting the secrets for $REPO"

# --- the Indeed account --------------------------------------------------
EMAIL="$(read_env INDEED_EMAIL)"
[ -n "$EMAIL" ] || fail "INDEED_EMAIL in $ENV_FILE"
set_secret_from_value INDEED_EMAIL "$EMAIL"

PASSWORD="$(read_env INDEED_PASSWORD)"
[ -n "$PASSWORD" ] || fail "INDEED_PASSWORD in $ENV_FILE"
set_secret_from_value INDEED_PASSWORD "$PASSWORD"

# --- the OpenAI key ------------------------------------------------------
if [ -n "$(read_env OPENAI_API_KEY || true)" ]; then
  set_secret_from_value OPENAI_API_KEY "$(read_env OPENAI_API_KEY)"
else
  echo "  skipped OPENAI_API_KEY (empty in $ENV_FILE)"
fi

# --- the approved answers ------------------------------------------------
[ -f "$ANSWERS" ] || fail "$ANSWERS"
set_secret_from_file INDEED_ANSWERS_JSON "$ANSWERS"

# --- the résumé, in chunks ----------------------------------------------
[ -f "$RESUME" ] || fail "$RESUME (put your résumé there, unchanged, with that exact name)"
BASE64_FILE="$(mktemp)"
trap 'rm -f "$BASE64_FILE"' EXIT
openssl base64 -A -in "$RESUME" -out "$BASE64_FILE"

TOTAL="$(wc -c < "$BASE64_FILE" | tr -d ' ')"
OFFSET=0
INDEX=1
while [ "$OFFSET" -lt "$TOTAL" ]; do
  LENGTH="$CHUNK_SIZE"
  if [ $((OFFSET + LENGTH)) -gt "$TOTAL" ]; then
    LENGTH=$((TOTAL - OFFSET))
  fi
  dd if="$BASE64_FILE" bs=1 skip="$OFFSET" count="$LENGTH" 2>/dev/null \
    | gh secret set "RESUME_PDF_BASE64_PART_${INDEX}" --repo "$REPO" >/dev/null
  echo "  set RESUME_PDF_BASE64_PART_${INDEX}"
  INDEX=$((INDEX + 1))
  OFFSET=$((OFFSET + LENGTH))
done

echo
echo "Done. The schedule will use these on its next run."
