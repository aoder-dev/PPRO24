#!/usr/bin/env bash
# Deprecated shim: the checks moved to tools/check.js so they also run on
# Windows, where this panel actually has to be installed and tested.
# Kept so an existing habit or CI step keeps working; it just delegates.
set -uo pipefail
exec node "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/check.js" "$@"
