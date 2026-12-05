#!/usr/bin/env bash
# tools/package-zxp.sh — build a signed .zxp for the panel.
#
#   bash tools/package-zxp.sh                 # dev build, throwaway self-signed cert
#   ZXP_CERT=~/certs/adobe.p12 \
#     ZXP_CERT_PASSWORD=… SPB_RELEASE=1 \
#     bash tools/package-zxp.sh               # production build, your own certificate
#
# The .zxp is Adobe's signed extension package (a ZIP with a signature), installed
# with ExManCmd / the Creative Cloud desktop app / a double-click on a machine
# that has the Extension Manager. Adobe's ZXPSignCmd does the signing:
#
#   https://github.com/Adobe-CEP/CEP-Resources/tree/master/ZXPSignCMD
#
# This script does NOT bundle ZXPSignCmd and never stores a certificate: the sign
# command is resolved from ZXP_SIGN_CMD, then PATH, then the usual install
# locations, and the certificate only ever comes from the environment.
#
# Without ZXPSignCmd the script stages and validates everything, prints how to get
# the tool, emits a single `SKIPPED (no ZXPSignCmd)` line and exits 0 — CI images
# and contributor machines without the Adobe tool must not fail a build.
#
# Exclusions match tools/package.sh exactly (see .zxpignore for the list):
#   · extension/.debug  — the DevTools port file; shipping it would open a port
#   · extension/uxp/    — the unverified 25.x adapter skeleton
#   · OS junk           — .DS_Store, Thumbs.db, desktop.ini
#
# Output: dist/com.scenepack.builder-<version>.zxp (dist/ is build output).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

BUNDLE="com.scenepack.builder"
EXT="$ROOT/extension"
DIST="$ROOT/dist"
DEV_CERT_DIR="$DIST/zxp-dev"
DEV_CERT="$DEV_CERT_DIR/spb-dev-cert.p12"
# A throwaway passphrase for the throwaway dev cert. It protects nothing: the
# key is generated on this machine, never leaves dist/, and is not a secret.
DEV_CERT_PASSWORD="spb-dev-only"
DEFAULT_TSA="http://timestamp.digicert.com"

usage() {
  sed -n '2,26p' "$0" | sed 's/^# \{0,1\}//'
}

for arg in "$@"; do
  case "$arg" in
    -h|--help) usage; exit 0 ;;
    *) printf 'package-zxp: unknown option %s (try --help)\n' "$arg" >&2; exit 2 ;;
  esac
done

info() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'package-zxp: %s\n' "$*" >&2; exit 1; }

# ── version ────────────────────────────────────────────────────────────────────
[ -d "$EXT" ] || die "$EXT is missing; run this from a checkout of the panel."
command -v node >/dev/null 2>&1 || die "node is required to read the version from package.json."
VERSION="$(node -e "process.stdout.write(String(require('./package.json').version || ''))")"
[ -n "$VERSION" ] || die "package.json has no version."

ZXP="$DIST/$BUNDLE-$VERSION.zxp"

# ── locate ZXPSignCmd ─────────────────────────────────────────────────────────
find_sign_cmd() {
  if [ -n "${ZXP_SIGN_CMD:-}" ]; then
    [ -f "$ZXP_SIGN_CMD" ] && [ -x "$ZXP_SIGN_CMD" ] && { printf '%s' "$ZXP_SIGN_CMD"; return 0; }
    warn "ZXP_SIGN_CMD is set to '$ZXP_SIGN_CMD' but that is not an executable file; ignoring it."
  fi
  local name found
  for name in ZXPSignCmd zxpsigncmd; do
    found="$(command -v "$name" 2>/dev/null || true)"
    [ -n "$found" ] && { printf '%s' "$found"; return 0; }
    for found in \
      "/Applications/ZXPSignCMD/ZXPSignCmd" \
      "$HOME/Applications/ZXPSignCMD/ZXPSignCmd" \
      "/usr/local/bin/ZXPSignCmd" \
      "/opt/ZXPSignCMD/ZXPSignCmd" \
      "${PROGRAMFILES:-/c/Program Files}/ZXPSignCMD/ZXPSignCmd.exe" \
      "/c/ZXPSignCMD/ZXPSignCmd.exe" \
      "$HOME/Downloads/ZXPSignCMD-64bit/ZXPSignCmd" \
      "$HOME/Downloads/ZXPSignCMD-64bit/ZXPSignCmd.exe"
    do
      if [ -n "$found" ] && [ -f "$found" ]; then printf '%s' "$found"; return 0; fi
    done
  done
  return 1
}

# ── stage the runtime tree (identical to the ZIP's contents) ──────────────────
stage_tree() {
  local stage="$1"
  mkdir -p "$stage/$BUNDLE"
  local entry
  while IFS= read -r entry; do
    cp -R "$entry" "$stage/$BUNDLE/"
  done < <(find "$EXT" -mindepth 1 -maxdepth 1 ! -name '.debug' ! -name 'uxp' -print)
  find "$stage" \( -name '.DS_Store' -o -name 'Thumbs.db' -o -name 'desktop.ini' \) -type f -delete
  [ -f "$stage/$BUNDLE/CSXS/manifest.xml" ] || die "$BUNDLE/CSXS/manifest.xml is missing; the package would not load."
  if [ -e "$stage/$BUNDLE/.debug" ]; then
    die "refusing to package .debug (the DevTools port file)."
  fi
  if [ -d "$stage/$BUNDLE/uxp" ]; then
    die "refusing to package the unverified uxp/ skeleton."
  fi
}

mkdir -p "$DIST"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/spb-zxp-XXXXXX")"
cleanup() { rm -rf "$STAGE"; }
trap cleanup EXIT

stage_tree "$STAGE"
FILE_COUNT="$(find "$STAGE/$BUNDLE" -type f | wc -l | tr -d ' ')"
info "Staged $FILE_COUNT file(s) for $BUNDLE $VERSION."

SIGN_CMD="$(find_sign_cmd || true)"
if [ -z "$SIGN_CMD" ] && [ "${SPB_RELEASE:-0}" = "1" ]; then
  die "SPB_RELEASE=1 but ZXPSignCmd was not found, so no signed package could be produced. Install it (see below) or unset SPB_RELEASE for a development build."
fi
if [ -z "$SIGN_CMD" ]; then
  cat >&2 <<EOF

ZXPSignCmd was not found, so no signed .zxp was produced.

  Get it:  https://github.com/Adobe-CEP/CEP-Resources/tree/master/ZXPSignCMD
           (download the ZXPSignCMD-<platform> archive for your OS and unzip it)

  Then:    ZXP_SIGN_CMD=/path/to/ZXPSignCmd bash tools/package-zxp.sh

  Or put the executable on PATH as 'ZXPSignCmd'.

  The installable ZIP (bash tools/package.sh) does not need this tool.
EOF
  info "SKIPPED (no ZXPSignCmd)"
  exit 0
fi
info "Using ZXPSignCmd: $SIGN_CMD"

# ── pick the certificate ──────────────────────────────────────────────────────
CERT=""
CERT_PASSWORD=""
DEV_CERT_IN_USE=0

if [ -n "${ZXP_CERT:-}" ]; then
  [ -f "$ZXP_CERT" ] || die "ZXP_CERT points at '$ZXP_CERT', which does not exist."
  CERT="$ZXP_CERT"
  CERT_PASSWORD="${ZXP_CERT_PASSWORD:-}"
  if [ -z "$CERT_PASSWORD" ]; then
    die "ZXP_CERT is set but ZXP_CERT_PASSWORD is empty; ZXPSignCmd needs the .p12 password."
  fi
elif [ "${SPB_RELEASE:-0}" = "1" ]; then
  die "SPB_RELEASE=1 requires a real certificate: set ZXP_CERT (a .p12) and ZXP_CERT_PASSWORD. A self-signed dev certificate must not ship as a release."
else
  DEV_CERT_IN_USE=1
  if [ ! -f "$DEV_CERT" ]; then
    command -v openssl >/dev/null 2>&1 || die "openssl is required to create the throwaway development certificate (or set ZXP_CERT to use your own)."
    mkdir -p "$DEV_CERT_DIR"
    info "Creating a throwaway self-signed certificate in $DEV_CERT_DIR …"
    openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
      -keyout "$DEV_CERT_DIR/spb-dev-key.pem" \
      -out "$DEV_CERT_DIR/spb-dev-cert.pem" \
      -subj "/CN=Character Scenepack Builder (development)" >/dev/null 2>&1 \
      || die "openssl failed to create the development certificate."
    openssl pkcs12 -export \
      -inkey "$DEV_CERT_DIR/spb-dev-key.pem" \
      -in "$DEV_CERT_DIR/spb-dev-cert.pem" \
      -out "$DEV_CERT" \
      -passout "pass:$DEV_CERT_PASSWORD" >/dev/null 2>&1 \
      || die "openssl failed to convert the development certificate to .p12."
  fi
  [ -f "$DEV_CERT" ] || die "the development certificate at $DEV_CERT could not be created."
  CERT="$DEV_CERT"
  CERT_PASSWORD="$DEV_CERT_PASSWORD"
  warn "signing with a THROWAWAY self-signed certificate ($DEV_CERT)."
  warn "This .zxp only installs on a machine with PlayerDebugMode enabled and must not be redistributed as a production build."
fi

# ── sign ──────────────────────────────────────────────────────────────────────
TSA_ARGS=""
TSA_URL="${ZXP_TSA:-$DEFAULT_TSA}"
if [ "$DEV_CERT_IN_USE" = "1" ]; then
  # A dev build should work offline: no timestamp authority round trip.
  info "Dev build: skipping the timestamp authority (set ZXP_TSA to enable it)."
else
  TSA_ARGS="-tsa $TSA_URL"
  info "Timestamping via $TSA_URL"
fi

rm -f "$ZXP"
info "Signing …"
# shellcheck disable=SC2086  # TSA_ARGS is a deliberate two-word flag pair.
if ! "$SIGN_CMD" -sign "$STAGE/$BUNDLE" "$ZXP" "$CERT" "$CERT_PASSWORD" $TSA_ARGS; then
  rm -f "$ZXP"
  die "ZXPSignCmd failed to sign the package (see its output above). Check the certificate, its password and the timestamp URL."
fi

[ -s "$ZXP" ] || die "$ZXP was not written."

SIZE="$(wc -c < "$ZXP" | tr -d ' ')"
if command -v sha256sum >/dev/null 2>&1; then
  HASH="$(sha256sum "$ZXP" | awk '{print $1}')"
else
  HASH="$(shasum -a 256 "$ZXP" | awk '{print $1}')"
fi
info ""
info "Signed $FILE_COUNT file(s) · version $VERSION · $SIZE bytes"
info "  $ZXP"
info "  sha256 $HASH"
if [ "$DEV_CERT_IN_USE" = "1" ]; then
  info ""
  info "Development package: install it with PlayerDebugMode enabled (docs/SETUP-AND-USAGE.md §2)."
else
  info ""
  info "Production package signed with $CERT. Publish it next to the ZIP and its SHA-256."
fi
