#!/usr/bin/env bash
# The Mac app click-through from this machine: starts the "Mac click-through"
# workflow (an Offstage Mac does the work, .offstage/mac-qa.mjs), waits, and
# opens the sealed output into the directory given: screenshots of each
# screen, the signature, notarization and Gatekeeper checks, what the web view loaded,
# Sparkle's update from the release before the latest.
# Usage: scripts/mac-qa.sh <out-dir> [git ref]
set -euo pipefail
out="${1:?usage: scripts/mac-qa.sh <out-dir> [git ref]}"
ref="${2:-main}"
key="$(mktemp -d)"
trap 'rm -rf "$key"' EXIT
openssl genrsa -out "$key/private.pem" 3072 2>/dev/null
openssl rsa -in "$key/private.pem" -pubout -out "$key/public.pem" 2>/dev/null
started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
gh workflow run mac-qa.yml --ref "$ref" -f public_key="$(base64 -w0 "$key/public.pem")"
run=""
for _ in $(seq 30); do
  sleep 4
  run=$(gh run list --workflow mac-qa.yml --event workflow_dispatch --created ">=$started" --json databaseId --jq '.[0].databaseId')
  [[ -n "$run" ]] && break
done
[[ -n "$run" ]] || { echo "the run did not appear"; exit 1; }
echo "run $run"
code=0
gh run watch "$run" --exit-status --interval 20 > /dev/null || code=$?
gh run view "$run" --log 2>/dev/null | grep -E "offstage: |installed Rudder|finding: |screenshot|run: |update: |failed: " | sed 's/^.*Z //' || true
mkdir -p "$out"
gh run download "$run" --name mac-qa-sealed --dir "$key/sealed"
openssl pkeyutl -decrypt -inkey "$key/private.pem" -in "$key/sealed/pass.enc" -out "$key/pass"
openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$key/pass" -in "$key/sealed/out.tgz.enc" | tar -xzf - -C "$out" --strip-components=1
echo "output in $out"
exit "$code"
