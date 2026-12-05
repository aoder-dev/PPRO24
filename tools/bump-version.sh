#!/usr/bin/env bash
# tools/bump-version.sh — set the version in every file that carries one.
#
# The panel, the host script, both manifests, package.json and the lockfile all
# have to agree: tools/check.sh fails when they do not, and the release workflow
# refuses a tag that disagrees with package.json. This script is the one place
# that edits them together.
#
# Usage
#   bash tools/bump-version.sh 1.5.0
#   bash tools/bump-version.sh 1.5.0 --dry-run
#
# Files (eight version fields)
#   package.json                      version
#   package-lock.json                 version + packages[""].version
#   extension/jsx/hostscript.jsx      var SPB_VERSION = '…';
#   extension/js/state.js             var VERSION = '…';
#   extension/CSXS/manifest.xml       ExtensionBundleVersion + <Extension Version>
#   extension/uxp/manifest.json       version
#
# Edits are exact: JSON files are parsed and re-written (2-space indent, one
# trailing newline) so no unrelated key can be touched, the two JS assignments
# must match exactly once, and the XML attributes are replaced by name. Every
# field is read back afterwards and the script fails if anything still differs.
#
# Testing: set SPB_ROOT to a checkout copy to run against it, e.g.
#   SPB_ROOT=/tmp/checkout bash tools/bump-version.sh 1.5.0 --dry-run
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="${SPB_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"

usage() {
  printf 'usage: bash tools/bump-version.sh <major.minor.patch> [--dry-run]\n' >&2
  printf '       SPB_ROOT=<dir> may point at another checkout (testing only).\n' >&2
  exit 2
}

VERSION=""
DRY_RUN=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -*)
      printf 'bump-version: unknown option %s\n' "$arg" >&2
      usage
      ;;
    *)
      if [ -n "$VERSION" ]; then
        printf 'bump-version: only one version may be given (got %s and %s)\n' "$VERSION" "$arg" >&2
        usage
      fi
      VERSION="$arg"
      ;;
  esac
done

if [ -z "$VERSION" ]; then
  usage
fi

# Strict semver without a pre-release/build suffix: a tag has to be v<version>
# and the release workflow compares the two literally.
if ! printf '%s' "$VERSION" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'; then
  printf 'bump-version: "%s" is not a major.minor.patch version (e.g. 1.5.0)\n' "$VERSION" >&2
  exit 2
fi

if [ ! -f "$ROOT/package.json" ] || [ ! -d "$ROOT/extension" ]; then
  printf 'bump-version: %s does not look like the panel repository.\n' "$ROOT" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  printf 'bump-version: node is required to edit the JSON files safely.\n' >&2
  exit 1
fi

printf 'bump-version: target %s\n' "$VERSION"
printf '  root: %s\n' "$ROOT"
if [ "$DRY_RUN" -eq 1 ]; then
  printf '  mode: dry run (nothing is written)\n'
else
  printf '  mode: write\n'
fi

node - "$ROOT" "$VERSION" "$DRY_RUN" <<'JS'
'use strict';

const fs = require('fs');
const path = require('path');

const [root, next, dryRunArg] = process.argv.slice(2);
const dryRun = dryRunArg === '1';

const FILES = {
  pkg: 'package.json',
  lock: 'package-lock.json',
  host: 'extension/jsx/hostscript.jsx',
  state: 'extension/js/state.js',
  csxs: 'extension/CSXS/manifest.xml',
  uxp: 'extension/uxp/manifest.json'
};

function abs(rel) {
  return path.join(root, rel);
}

/** Prints one actionable line and stops: a stack trace helps nobody here. */
function fail(message) {
  console.error('bump-version: ' + message);
  process.exit(1);
}

function read(rel) {
  try {
    return fs.readFileSync(abs(rel), 'utf8');
  } catch (err) {
    fail('cannot read ' + rel + ': ' + err.message);
  }
}

/** Reports every version field with its current value. */
function inspect() {
  const pkg = JSON.parse(read(FILES.pkg));
  const lock = JSON.parse(read(FILES.lock));
  const uxp = JSON.parse(read(FILES.uxp));
  const host = read(FILES.host);
  const state = read(FILES.state);
  const csxs = read(FILES.csxs);

  const hostMatch = host.match(/var SPB_VERSION = '([^']+)';/);
  const stateMatch = state.match(/var VERSION = '([^']+)';/);
  const bundleMatch = csxs.match(/ExtensionBundleVersion="([^"]+)"/);
  const panelMatch = csxs.match(/<Extension Id="com\.scenepack\.builder\.panel" Version="([^"]+)"/);
  const lockRoot = lock.packages && lock.packages[''] ? lock.packages[''].version : undefined;

  return [
    { label: 'package.json version', file: FILES.pkg, value: pkg.version },
    { label: 'package-lock.json version', file: FILES.lock, value: lock.version },
    { label: 'package-lock.json packages[""]', file: FILES.lock, value: lockRoot },
    { label: 'hostscript.jsx SPB_VERSION', file: FILES.host, value: hostMatch && hostMatch[1] },
    { label: 'state.js VERSION', file: FILES.state, value: stateMatch && stateMatch[1] },
    { label: 'CSXS ExtensionBundleVersion', file: FILES.csxs, value: bundleMatch && bundleMatch[1] },
    { label: 'CSXS Extension Version', file: FILES.csxs, value: panelMatch && panelMatch[1] },
    { label: 'uxp/manifest.json version', file: FILES.uxp, value: uxp.version }
  ];
}

const before = inspect();
if (before.length !== 8) {
  fail('expected 8 version fields, found ' + before.length);
}
for (const row of before) {
  if (typeof row.value !== 'string' || !row.value) {
    fail('could not read the current version from ' + row.file + ' (' + row.label + '). ' +
      'Add the field back, or bump the version by hand once.');
  }
}

if (dryRun) {
  console.log('  current versions:');
  for (const row of before) {
    console.log('    ' + row.label.padEnd(36) + row.value + '  →  ' + next);
  }
  const files = [...new Set(before.map((row) => row.file))];
  console.log('  files that would be edited:');
  for (const file of files) console.log('    ' + file);
  const disagree = [...new Set(before.map((row) => row.value))].length > 1;
  if (disagree) {
    console.log('  note: the current values already disagree; this run would make all eight match.');
  }
  console.log('  dry run: nothing was written.');
  process.exit(0);
}

/* ── JSON files: parse, set, re-serialise ─────────────────────────────── */

function writeJson(rel, mutate) {
  const file = abs(rel);
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    fail(rel + ' is not valid JSON: ' + err.message);
  }
  mutate(data);
  // npm writes 2-space JSON with one trailing newline; matching that keeps the
  // diff to the version lines instead of reformatting the whole lockfile.
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

writeJson(FILES.pkg, (data) => {
  data.version = next;
});

writeJson(FILES.lock, (data) => {
  data.version = next;
  if (!data.packages || !data.packages['']) {
    fail('package-lock.json has no packages[""] entry to version');
  }
  data.packages[''].version = next;
});

writeJson(FILES.uxp, (data) => {
  data.version = next;
});

/* ── JS assignments: exactly one match each ───────────────────────────── */

function replaceOnce(rel, pattern, replacement, label) {
  const file = abs(rel);
  const text = fs.readFileSync(file, 'utf8');
  const matches = text.match(new RegExp(pattern, 'g')) || [];
  if (matches.length !== 1) {
    fail(label + ': expected exactly one match in ' + rel + ', found ' + matches.length);
  }
  fs.writeFileSync(file, text.replace(new RegExp(pattern), replacement));
}

replaceOnce(FILES.host, "var SPB_VERSION = '[^']+';", "var SPB_VERSION = '" + next + "';", 'hostscript.jsx');
replaceOnce(FILES.state, "var VERSION = '[^']+';", "var VERSION = '" + next + "';", 'state.js');

/* ── XML attributes ───────────────────────────────────────────────────── */

{
  const file = abs(FILES.csxs);
  let text = fs.readFileSync(file, 'utf8');
  const bundle = /ExtensionBundleVersion="[^"]+"/g;
  const panel = /(<Extension Id="com\.scenepack\.builder\.panel" Version=")[^"]+(")/g;
  if ((text.match(bundle) || []).length !== 1) {
    fail('CSXS/manifest.xml: expected one ExtensionBundleVersion, found ' +
      (text.match(bundle) || []).length);
  }
  if ((text.match(panel) || []).length !== 1) {
    fail('CSXS/manifest.xml: expected one <Extension … Version="…"> element, found ' +
      (text.match(panel) || []).length);
  }
  text = text.replace(/ExtensionBundleVersion="[^"]+"/, 'ExtensionBundleVersion="' + next + '"');
  text = text.replace(/(<Extension Id="com\.scenepack\.builder\.panel" Version=")[^"]+(")/,
    '$1' + next + '$2');
  fs.writeFileSync(file, text);
}

/* ── Verify every field reads back as the new version ─────────────────── */

const after = inspect();
const wrong = after.filter((row) => row.value !== next);
if (wrong.length) {
  for (const row of wrong) {
    console.error('  FAIL ' + row.label + ' is ' + row.value + ' in ' + row.file);
  }
  fail(wrong.length + ' version field(s) did not take the new version');
}

console.log('  updated:');
for (const row of after) {
  console.log('    ' + row.label.padEnd(36) + row.value);
}
console.log('  8 of 8 fields read ' + next + '.');
JS

if [ "$DRY_RUN" -eq 0 ]; then
  printf '\nbump-version: next steps\n'
  printf '  1. bash tools/check.sh          # versions, syntax, host + panel + timecode tests\n'
  printf '  2. git add -A && git commit -m "chore: release %s"\n' "$VERSION"
  printf '  3. git tag v%s && git push origin main --tags   # the tag builds the release ZIP\n' "$VERSION"
fi
