#!/usr/bin/env bash
# tools/package.sh — build the installable release ZIP.
#
# The archive contains a single top-level folder, com.scenepack.builder/, with
# the extension's runtime files inside it, so unzipping it into the CEP
# extensions folder produces exactly the bundle Premiere loads:
#
#   unzip dist/com.scenepack.builder-1.4.0.zip -d "<CEP extensions folder>"
#
# Deliberately excluded:
#   · extension/.debug   — the Chrome DevTools port file. Shipping it would
#                          open a debugging port on every user's machine.
#   · extension/uxp/     — the UXP (Premiere 25.x+) adapter skeleton is
#                          unverified and is not part of a CEP install; shipping
#                          it only invites someone to load a half-finished port.
#   · OS junk            — .DS_Store, Thumbs.db, desktop.ini.
#
# Output: dist/com.scenepack.builder-<version>.zip (dist/ is build output and
# must not be committed). Safe to re-run: the archive is replaced each time.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BUNDLE="com.scenepack.builder"
EXT="$ROOT/extension"
DIST="$ROOT/dist"

if [ ! -d "$EXT" ]; then
  printf 'package: %s is missing; run this from a checkout of the panel.\n' "$EXT" >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  printf 'package: node is required to read the version from package.json.\n' >&2
  exit 1
fi

VERSION="$(node -e "process.stdout.write(String(require('./package.json').version || ''))")"
if [ -z "$VERSION" ]; then
  printf 'package: package.json has no version.\n' >&2
  exit 1
fi

ZIP="$DIST/$BUNDLE-$VERSION.zip"
mkdir -p "$DIST"
rm -f "$ZIP"

STAGE="$(mktemp -d "${TMPDIR:-/tmp}/spb-package-XXXXXX")"
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

# Copy the runtime tree, minus the debug port file. The copy (rather than zip
# exclude patterns) keeps the archive free of hidden files we did not think of.
mkdir -p "$STAGE/$BUNDLE"
while IFS= read -r entry; do
  cp -R "$entry" "$STAGE/$BUNDLE/"
done < <(find "$EXT" -mindepth 1 -maxdepth 1 ! -name '.debug' ! -name 'uxp' -print)

# OS junk can appear anywhere in a working tree, not only at the top level.
find "$STAGE" \( -name '.DS_Store' -o -name 'Thumbs.db' -o -name 'desktop.ini' \) -type f -delete

if [ ! -f "$STAGE/$BUNDLE/CSXS/manifest.xml" ]; then
  printf 'package: %s/CSXS/manifest.xml is missing; the bundle would not load.\n' "$BUNDLE" >&2
  exit 1
fi

if command -v zip >/dev/null 2>&1; then
  ( cd "$STAGE" && zip -qr -X "$ZIP" "$BUNDLE" )
elif command -v python3 >/dev/null 2>&1; then
  python3 - "$STAGE" "$ZIP" "$BUNDLE" <<'PY'
import os
import sys
import zipfile

stage, zip_path, bundle = sys.argv[1], sys.argv[2], sys.argv[3]
root = os.path.join(stage, bundle)
with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, stage)
            archive.write(full, rel.replace(os.sep, "/"))
PY
else
  printf 'package: neither zip nor python3 is available; install one and re-run.\n' >&2
  exit 1
fi

if [ ! -s "$ZIP" ]; then
  printf 'package: %s was not written.\n' "$ZIP" >&2
  exit 1
fi

# Guard the exclusions that matter: a shipped .debug file would open a
# DevTools port for anyone who installs the panel, and the uxp/ skeleton is not
# a working adapter yet.
if command -v unzip >/dev/null 2>&1; then
  if unzip -Z1 "$ZIP" | grep -qx "$BUNDLE/.debug"; then
    rm -f "$ZIP"
    printf 'package: refusing to ship .debug (the DevTools port file).\n' >&2
    exit 1
  fi
  if unzip -Z1 "$ZIP" | grep -q "$BUNDLE/uxp/"; then
    rm -f "$ZIP"
    printf 'package: refusing to ship the unverified uxp/ skeleton.\n' >&2
    exit 1
  fi
fi

# Publish the checksum next to the archive: the release workflow renders it into
# the release body, and a user can run `sha256sum -c SHA256SUMS.txt` in the
# unzip folder to confirm a download is intact.
if command -v sha256sum >/dev/null 2>&1; then
  SHA256="$(sha256sum "$ZIP" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  SHA256="$(shasum -a 256 "$ZIP" | awk '{print $1}')"
else
  printf 'package: neither sha256sum nor shasum is available; cannot checksum the archive.\n' >&2
  exit 1
fi

if ! printf '%s' "$SHA256" | grep -Eq '^[0-9a-f]{64}$'; then
  printf 'package: %s did not produce a SHA-256 digest.\n' "$ZIP" >&2
  exit 1
fi

# POSIX two-space format, exactly what `sha256sum -c` reads back.
printf '%s  %s\n' "$SHA256" "$(basename "$ZIP")" > "$DIST/SHA256SUMS.txt"

COUNT="$(find "$STAGE/$BUNDLE" -type f | wc -l | tr -d ' ')"
SIZE="$(wc -c < "$ZIP" | tr -d ' ')"

printf 'Packaged %s file(s) · version %s · %s bytes\n' "$COUNT" "$VERSION" "$SIZE"
printf '  %s\n' "$ZIP"
printf '  SHA-256 %s\n' "$SHA256"
printf '  %s\n' "$DIST/SHA256SUMS.txt"
