#!/usr/bin/env bash
# Link (or copy) the panel into the CEP extensions folder.
#
#   tools/install-cep.sh            # symlink, current user
#   tools/install-cep.sh --system   # symlink into the system-wide folder (sudo)
#   tools/install-cep.sh --copy     # copy instead of symlink
#   tools/install-cep.sh --remove
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/extension"
BUNDLE_ID="com.scenepack.builder"

MODE="link"
SCOPE="user"
for arg in "$@"; do
  case "$arg" in
    --system) SCOPE="system" ;;
    --copy)   MODE="copy" ;;
    --remove) MODE="remove" ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

case "$(uname -s)" in
  Darwin)
    if [ "$SCOPE" = "system" ]; then
      BASE="/Library/Application Support/Adobe/CEP/extensions"
      SUDO="sudo"
    else
      BASE="$HOME/Library/Application Support/Adobe/CEP/extensions"
      SUDO=""
    fi
    ;;
  MINGW*|MSYS*|CYGWIN*)
    BASE="$APPDATA/Adobe/CEP/extensions"
    SUDO=""
    ;;
  *)
    echo "Premiere Pro runs on macOS/Windows only; on other systems this script only validates the repo." >&2
    BASE=""
    ;;
esac

if [ -z "$BASE" ]; then
  "$ROOT/tools/check.sh"
  exit 0
fi

DEST="$BASE/$BUNDLE_ID"

if [ "$MODE" = "remove" ]; then
  $SUDO rm -rf "$DEST"
  echo "Removed $DEST"
  exit 0
fi

[ -f "$SRC/CSXS/manifest.xml" ] || { echo "extension/CSXS/manifest.xml is missing" >&2; exit 1; }
$SUDO mkdir -p "$BASE"
$SUDO rm -rf "$DEST"

if [ "$MODE" = "copy" ]; then
  $SUDO cp -R "$SRC" "$DEST"
  echo "Copied the panel to $DEST"
else
  $SUDO ln -sfn "$SRC" "$DEST"
  echo "Linked $DEST -> $SRC"
fi

cat <<'EOF'

Next:
  1) Allow unsigned panels (then restart Premiere Pro):

     macOS:
       defaults write com.adobe.CSXS.11 PlayerDebugMode 1
       defaults write com.adobe.CSXS.12 PlayerDebugMode 1
       killall cfprefsd

     Windows (regedit, String value PlayerDebugMode = 1):
       HKEY_CURRENT_USER\SOFTWARE\Adobe\CSXS.11
       HKEY_CURRENT_USER\SOFTWARE\Adobe\CSXS.12

  2) Premiere Pro 2024 -> Window > Extensions > Character Scenepack Builder
  3) Optional DevTools: http://localhost:8092 while the panel is open
EOF
