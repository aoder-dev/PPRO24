#!/usr/bin/env bash
# Repo checks: JS/JSX syntax, manifest/JSON validity, and the ExtendScript logic
# tests that run hostscript.jsx against a stubbed Premiere DOM.
# Every step reports its own exit status and the script fails if any step fails.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
STATUS=0

step() { printf '\n== %s ==\n' "$1"; }
fail() { printf 'FAIL: %s\n' "$1"; STATUS=1; }

step "JavaScript syntax (panel)"
for f in extension/lib/*.js extension/js/*.js extension/uxp/host-uxp.js; do
  [ -f "$f" ] || continue
  if node --check "$f"; then printf '  ok   %s\n' "$f"; else fail "$f"; fi
done

step "ExtendScript syntax (host)"
# node --check refuses the .jsx extension, so parse a temporary .js copy.
HOST_TMP="$(mktemp "${TMPDIR:-/tmp}/hostscript-XXXXXX.js")"
cp extension/jsx/hostscript.jsx "$HOST_TMP"
if node --check "$HOST_TMP"; then
  printf '  ok   extension/jsx/hostscript.jsx\n'
else
  fail "extension/jsx/hostscript.jsx"
fi
rm -f "$HOST_TMP"

step "Panel wiring (ids used by panel.js exist in index.html)"
node - <<'JS'
const fs = require('fs');
const html = fs.readFileSync('extension/index.html', 'utf8');
const js = fs.readFileSync('extension/js/panel.js', 'utf8');
const htmlIds = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const used = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
const missing = [...used].filter((id) => !htmlIds.has(id));
if (missing.length) {
  console.log('  FAIL panel.js references missing ids: ' + missing.join(', '));
  process.exit(1);
}
console.log('  ok   ' + used.size + ' ids wired, ' + htmlIds.size + ' in the markup');
JS
[ $? -ne 0 ] && fail "panel wiring"

step "XML / JSON validity"
if command -v python3 >/dev/null 2>&1; then
  python3 - <<'PY'
import json, sys, xml.etree.ElementTree as ET
problems = []
for path in ("extension/CSXS/manifest.xml", "extension/.debug"):
    try:
        ET.parse(path)
        print("  ok   " + path)
    except Exception as exc:
        problems.append("%s: %s" % (path, exc))
for path in ("extension/uxp/manifest.json",):
    try:
        json.load(open(path, encoding="utf-8"))
        print("  ok   " + path)
    except Exception as exc:
        problems.append("%s: %s" % (path, exc))
if problems:
    for p in problems:
        print("  FAIL " + p)
    sys.exit(1)
PY
  [ $? -ne 0 ] && fail "xml/json validation"
else
  for f in extension/uxp/manifest.json; do
    node -e "JSON.parse(require('fs').readFileSync('$f','utf8'))" && printf '  ok   %s\n' "$f"
  done
fi

step "Host logic tests (stubbed Premiere DOM)"
if node tools/test-jsx.js; then
  printf '  ok   tools/test-jsx.js\n'
else
  fail "tools/test-jsx.js"
fi

step "Panel DOM tests (jsdom)"
if ! node -e "require.resolve('jsdom')" >/dev/null 2>&1; then
  printf '  jsdom is not installed: run "npm ci" (or "npm install") once.\n'
  fail "jsdom missing"
else
  if node tools/test-panel.js; then
    printf '  ok   tools/test-panel.js\n'
  else
    fail "tools/test-panel.js"
  fi
fi

step "Result"
if [ "$STATUS" -eq 0 ]; then
  echo "All checks passed."
else
  echo "Checks failed."
fi
exit "$STATUS"
