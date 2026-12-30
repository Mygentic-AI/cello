#!/usr/bin/env bash
# Signs and publishes <channel>.json + <channel>.json.sig to gs://cello-releases-celloprotocol/
# (served via Cloud CDN at https://releases.celloprotocol.com/<channel>.json).
#
# Usage:
#   scripts/publish-release-manifest.sh --channel latest --cli-version 0.0.356 [--mcp-http-version 0.2.8]
#
# Reads CELLO_RELEASE_KEY_HEX from the environment if set, otherwise fetches the latest version
# of `cello-release-signing-key` from GCP Secret Manager in project `cello-infra`.
set -euo pipefail

CHANNEL="latest"
CLI_VERSION=""
MCP_HTTP_VERSION=""
BUCKET="${CELLO_RELEASES_BUCKET:-gs://cello-releases-celloprotocol}"
GCP_PROJECT="${CELLO_GCP_PROJECT:-cello-infra}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --channel) CHANNEL="$2"; shift 2 ;;
    --cli-version) CLI_VERSION="$2"; shift 2 ;;
    --mcp-http-version) MCP_HTTP_VERSION="$2"; shift 2 ;;
    *) echo "Unknown arg: $1" >&2; exit 1 ;;
  esac
done

if [[ -z "$CLI_VERSION" ]]; then
  echo "Usage: $0 --channel <latest|beta> --cli-version <semver> [--mcp-http-version <semver>]" >&2
  exit 1
fi

if [[ -z "$MCP_HTTP_VERSION" ]]; then
  MCP_HTTP_VERSION="$(npm view @cello-protocol/mcp-http version 2>/dev/null || true)"
fi

if [[ -z "${CELLO_RELEASE_KEY_HEX:-}" ]]; then
  CELLO_RELEASE_KEY_HEX="$(gcloud secrets versions access latest --secret=cello-release-signing-key --project="$GCP_PROJECT")"
fi
export CELLO_RELEASE_KEY_HEX

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$(mktemp -d)"
trap 'rm -rf "$OUT_DIR"' EXIT

ARGS=(--channel "$CHANNEL" --cli-version "$CLI_VERSION" --out-dir "$OUT_DIR")
if [[ -n "$MCP_HTTP_VERSION" ]]; then
  ARGS+=(--mcp-http-version "$MCP_HTTP_VERSION")
fi

node "$REPO_ROOT/src/updater/sign-manifest.ts" "${ARGS[@]}"
gcloud storage cp \
  "$OUT_DIR/${CHANNEL}.json" \
  "$OUT_DIR/${CHANNEL}.json.sig" \
  "${BUCKET}/" \
  --cache-control="public, max-age=60" \
  --project="$GCP_PROJECT"

echo "Published https://releases.celloprotocol.com/${CHANNEL}.json (cli=${CLI_VERSION}, mcp-http=${MCP_HTTP_VERSION:-none})"
