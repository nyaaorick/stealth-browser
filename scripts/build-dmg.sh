#!/usr/bin/env bash
# scripts/build-dmg.sh — Build, Developer ID sign, optionally notarize, run mandatory
# anti-bot/Passkey/Widevine release gates on StealthBrowser.app, then package & sign StealthBrowser.dmg.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT_DIR/dist/StealthBrowser.app"
DMG="$ROOT_DIR/dist/StealthBrowser.dmg"
DMG_ROOT="$ROOT_DIR/dist/dmg-root"
SIGN_IDENTITY="${SB_SIGN_IDENTITY:-Developer ID Application: Pixel Psyche LLC (3K364SBQT3)}"
NOTARY_PROFILE="${SB_NOTARY_PROFILE:-}"
SKIP_GATE=0
FULL_GATE="${SB_FULL_GATE:-1}"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --notarize)
      if [[ $# -ge 2 && "$2" != --* ]]; then
        NOTARY_PROFILE="$2"
        shift 2
      else
        NOTARY_PROFILE="StealthBrowser-Notary"
        shift
      fi
      ;;
    --full-gate)
      FULL_GATE=1
      shift
      ;;
    --local-only)
      FULL_GATE=0
      shift
      ;;
    --skip-gate)
      SKIP_GATE=1
      shift
      ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/build-dmg.sh [options]
  --notarize [profile]   Notarize & staple StealthBrowser.app and StealthBrowser.dmg
  --full-gate            Run full remote + local --fingerprint --strict gate (default)
  --local-only           Run only local --fingerprint --local --strict gate
  --skip-gate            Skip pre-DMG doctor/fingerprint gate
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

unregister_kernel() {
  local target="$1"
  if [[ -x "$LSREGISTER" && -e "$target" ]]; then
    "$LSREGISTER" -u "$target" >/dev/null 2>&1 || true
  fi
}

clean_dmg_root() {
  if [[ -e "$DMG_ROOT" ]]; then
    chmod -R u+w "$DMG_ROOT" 2>/dev/null || true
    rm -rf "$DMG_ROOT"
  fi
}

echo "=== Step 1: Build StealthBrowser.app ==="
node "$ROOT_DIR/scripts/build-macos-app.mjs"

echo "=== Step 2: Sign StealthBrowser.app ==="
bash "$ROOT_DIR/scripts/sign-macos.sh" "$APP"

if [[ -n "$NOTARY_PROFILE" ]]; then
  echo "=== Step 3: Notarize & Staple StealthBrowser.app ==="
  APP_ZIP="$ROOT_DIR/dist/StealthBrowser.zip"
  rm -f "$APP_ZIP"
  ditto -c -k --keepParent "$APP" "$APP_ZIP"
  xcrun notarytool submit "$APP_ZIP" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$APP"
  xcrun stapler validate "$APP"
  spctl --assess --type execute --verbose=4 "$APP"
  rm -f "$APP_ZIP"
else
  echo "=== Step 3: Skipping .app notarization (self-use Chrome engine; pass --notarize to enable) ==="
fi

if [[ "$SKIP_GATE" -eq 0 ]]; then
  echo "=== Step 4: Mandatory Pre-DMG Release Gate on Signed .app ==="
  GATE_HOME="$(mktemp -d /tmp/sb-gate-home.XXXXXX)"
  GATE_SOCK="$(mktemp -d /tmp/sb-gate-sock.XXXXXX)"
  cleanup_gate() {
    SB_HOME="$GATE_HOME" SB_SOCKET_DIR="$GATE_SOCK" "$APP/Contents/MacOS/sb" stop --all >/dev/null 2>&1 || true
    rm -rf "$GATE_HOME" "$GATE_SOCK"
  }
  trap cleanup_gate EXIT

  export SB_HOME="$GATE_HOME"
  export SB_SOCKET_DIR="$GATE_SOCK"

  SB="$APP/Contents/MacOS/sb"
  "$SB" doctor
  if [[ "$FULL_GATE" -eq 1 ]]; then
    "$SB" doctor --fingerprint --strict
  else
    "$SB" doctor --fingerprint --local --strict
  fi
  "$SB" stop --all
  unset SB_HOME SB_SOCKET_DIR
  trap - EXIT
  cleanup_gate
else
  echo "⚠️  Skipping pre-DMG gate (--skip-gate)"
fi

echo "=== Step 5: Package & Sign StealthBrowser.dmg ==="
clean_dmg_root
rm -f "$DMG"
mkdir -p "$DMG_ROOT"
ditto "$APP" "$DMG_ROOT/StealthBrowser.app"
ln -s /Applications "$DMG_ROOT/Applications"

hdiutil create \
  -volname StealthBrowser \
  -srcfolder "$DMG_ROOT" \
  -ov \
  -format UDZO \
  "$DMG"

codesign --force --sign "$SIGN_IDENTITY" --timestamp \
  --identifier com.pixelpsyche.stealthbrowser.dmg "$DMG"

codesign --verify --verbose=4 "$DMG"
clean_dmg_root

if [[ -n "$NOTARY_PROFILE" ]]; then
  echo "=== Step 6: Notarize & Staple StealthBrowser.dmg ==="
  xcrun notarytool submit "$DMG" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
  spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG"
else
  echo ""
  echo "✅ Signed self-use DMG built at: $DMG"
fi
