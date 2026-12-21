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
SESSION_FILE="$ROOT/runtime/storage-state.b64"

# GitHub secrets hold 48 KB; stay comfortably under it.
CHUNK_SIZE=40000

fail() {
  echo "  MISSING: $1" >&2
  exit 1
}

read_env() {
  [ -f "$ENV_FILE" ] || return 0
  sed -n "s/^$1=//p" "$ENV_FILE" | head -1
}

# Ask for a value when it is not already in .env. The value is read from the
# terminal, so it never passes through a command line or a transcript.
ask() {
  local name="$1" label="$2" secret="$3" value
  value="$(read_env "$name")"
  if [ -n "$value" ]; then
    return 0
  fi
  # Without a terminal there is nobody to type the value, so stop rather than
  # wait for input that will never come.
  if [ ! -t 0 ]; then
    fail "$name (set it in $ENV_FILE, then run this again)"
  fi
  if [ "$secret" = "secret" ]; then
    printf '%s: ' "$label" >&2
    read -rs value
    printf '\n' >&2
  else
    printf '%s: ' "$label" >&2
    read -r value
  fi
  if [ -z "$value" ]; then
    fail "$name (nothing was entered)"
  fi
  printf '%s' "$value"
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
# A captured session comes first: it is the way in for an account that signs
# in with Google. Only when there is no session do we need the credentials.
if [ -f "$SESSION_FILE" ]; then
  set_secret_from_file INDEED_STORAGE_STATE_B64 "$SESSION_FILE"
  echo "  (using the captured session; INDEED_EMAIL and INDEED_PASSWORD are not needed)"
else
  EMAIL="$(ask INDEED_EMAIL "Indeed login email" "plain")"
  set_secret_from_value INDEED_EMAIL "$EMAIL"

  PASSWORD="$(ask INDEED_PASSWORD "Indeed password (not shown)" "secret")"
  set_secret_from_value INDEED_PASSWORD "$PASSWORD"
fi

# --- the OpenAI key ------------------------------------------------------
OPENAI_KEY="$(ask OPENAI_API_KEY "OpenAI API key (not shown)" "secret")"
set_secret_from_value OPENAI_API_KEY "$OPENAI_KEY"

# --- the approved answers ------------------------------------------------
[ -f "$ANSWERS" ] || fail "$ANSWERS"
set_secret_from_file INDEED_ANSWERS_JSON "$ANSWERS"

# --- the résumé, in chunks ----------------------------------------------
[ -f "$RESUME" ] || fail "$RESUME (put your résumé there, unchanged, with that exact name)"
BASE64_FILE="$(mktemp)"
trap 'rm -f "$BASE64_FILE"' EXIT
openssl base64 -A -in "$RESUME" -out "$BASE64_FILE"

TOTAL="$(wc -c < "$BASE64_FILE" | tr -d ' ')"

# A résumé that fits in one secret is stored as one secret.
if [ "$TOTAL" -le 47000 ]; then
  set_secret_from_file RESUME_PDF_BASE64 "$BASE64_FILE"
  echo
  echo "Done. The schedule will use these on its next run."
  exit 0
fi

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
