#!/usr/bin/env bash
# Runs the Bun TypeScript test suite for provider-cloud.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec bun test "$ROOT_DIR/tests/provider-cloud.test.ts" "$@"
