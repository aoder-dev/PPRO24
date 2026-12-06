#!/usr/bin/env bash
# Kept for CI and for anyone used to `bash tools/check.sh`; the checks
# themselves live in tools/check.js so `npm run check` also works on Windows,
# where bash is usually not on PATH.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

exec node tools/check.js
