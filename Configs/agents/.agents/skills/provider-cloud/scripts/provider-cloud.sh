#!/usr/bin/env bash
# Thin compatibility shim forwarding to the strict TypeScript Bun implementation.
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
exec bun "$SCRIPT_DIR/provider-cloud.ts" "$@"
