#!/usr/bin/env bash
# Run the GitHub Actions job locally with the same secrets and steps.
# Nothing is printed except the run's own summary lines.
set -euo pipefail
cd "$(dirname "$0")/.."

npm ci --no-audit --no-fund >/dev/null 2>&1
npm run build >/dev/null 2>&1

export OPENAI_API_KEY="$(sed -n 's/^OPENAI_API_KEY=//p' .env | head -1)"
export INDEED_ANSWERS_JSON="$(cat private/application_answers.json)"
export RESUME_PDF_BASE64="$(openssl base64 -A -in 'private/Alexander Anderson.pdf')"
export INDEED_STORAGE_STATE_B64="$(cat runtime/storage-state.b64 2>/dev/null || true)"
export HEADLESS=true
export LOG_LEVEL=info

echo "=== CI-STYLE RUN (same env as the workflow) ==="
npm start 2>&1 | tail -16
