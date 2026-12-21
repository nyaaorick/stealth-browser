#!/usr/bin/env bash
# scripts/sign-macos.sh — Sign slim Stealth Pilot.app binaries bottom-up with Developer ID + Hardened Runtime
# (3K364SBQT3), verify embedded Resources/kernel-lock.json, and run strict Mach-O audits.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP="${1:-$ROOT_DIR/dist/Stealth Pilot.app}"
SIGN_IDENTITY="${SB_SIGN_IDENTITY:-Developer ID Application: Pixel Psyche LLC (3K364SBQT3)}"
ENT_DIR="$ROOT_DIR/macos/entitlements"

if [[ ! -d "$APP" ]]; then
  echo "error: bundle not found: $APP" >&2
  exit 1
fi

if ! security find-identity -v -p codesigning | grep -Fq "$SIGN_IDENTITY"; then
  echo "error: signing identity not found in keychain: $SIGN_IDENTITY" >&2
  exit 1
fi

KERNEL_LOCK="$APP/Contents/Resources/kernel-lock.json"
LEGACY_EMBEDDED_CHROME="$APP/Contents/Helpers/browser/kernel/Google Chrome.app"
ENGINE_GUARD_BIN="$APP/Contents/Helpers/engine-guard"
APP_ENTITLEMENTS="$ENT_DIR/app.plist"
SPARKLE_FW="$APP/Contents/Frameworks/Sparkle.framework"
SPARKLE_VER="$SPARKLE_FW/Versions/B"

if [[ ! -f "$KERNEL_LOCK" || -L "$KERNEL_LOCK" ]]; then
  echo "error: Resources/kernel-lock.json missing at $KERNEL_LOCK" >&2
  exit 1
fi
if [[ ! -d "$SPARKLE_FW" || ! -f "$SPARKLE_VER/Sparkle" ]]; then
  echo "error: Sparkle.framework missing or incomplete at $SPARKLE_FW" >&2
  exit 1
fi
if [[ -e "$LEGACY_EMBEDDED_CHROME" ]]; then
  echo "error: slim bundle invariant violated — unexpected embedded Chrome found at $LEGACY_EMBEDDED_CHROME" >&2
  exit 1
fi
if [[ ! -f "$ENGINE_GUARD_BIN" || -L "$ENGINE_GUARD_BIN" ]]; then
  echo "error: engine-guard helper missing at $ENGINE_GUARD_BIN" >&2
  exit 1
fi
if [[ ! -f "$APP_ENTITLEMENTS" || -L "$APP_ENTITLEMENTS" ]]; then
  echo "error: app entitlements missing at $APP_ENTITLEMENTS" >&2
  exit 1
fi

python3 - "$KERNEL_LOCK" <<'PY'
import json, sys
p = sys.argv[1]
with open(p, "r", encoding="utf-8") as fh:
    lock = json.load(fh)
if lock.get("schemaVersion") != 1 or lock.get("teamIdentifier") != "EQHXZ8M8AV" or lock.get("bundleId") != "com.google.Chrome":
    raise SystemExit(f"Invalid kernel-lock.json at {p}")
print(f"[sign] Verified Resources/kernel-lock.json (Chrome v{lock['version']}, team={lock['teamIdentifier']}, fallback={lock['fallback']['repo']}@{lock['fallback']['tag']})")
PY

sign_bin() {
  local target="$1"
  local ent="${2:-}"
  if [[ -n "$ent" ]]; then
    codesign --force --sign "$SIGN_IDENTITY" --options runtime --timestamp --entitlements "$ent" "$target"
  else
    codesign --force --sign "$SIGN_IDENTITY" --options runtime --timestamp "$target"
  fi
}

echo "[sign] 1/3 signing Sparkle.framework strictly inside-out..."
sign_bin "$SPARKLE_VER/XPCServices/Installer.xpc"
codesign --force --sign "$SIGN_IDENTITY" --options runtime --timestamp --preserve-metadata=entitlements "$SPARKLE_VER/XPCServices/Downloader.xpc"
sign_bin "$SPARKLE_VER/Autoupdate"
sign_bin "$SPARKLE_VER/Updater.app"
sign_bin "$SPARKLE_FW"

echo "[sign] 2/3 signing embedded Node, vdisplay, engine-guard, and sb CLI..."
sign_bin "$APP/Contents/Helpers/node" "$ENT_DIR/node.plist"
sign_bin "$APP/Contents/Helpers/vdisplay"
sign_bin "$ENGINE_GUARD_BIN"
sign_bin "$APP/Contents/MacOS/sb"

echo "[sign] 3/3 signing StealthBrowser binary & outer bundle..."
sign_bin "$APP/Contents/MacOS/StealthBrowser" "$APP_ENTITLEMENTS"
sign_bin "$APP" "$APP_ENTITLEMENTS"

echo "[verify] running strict deep verification on Stealth Pilot.app..."
codesign --verify --deep --strict --verbose=4 "$APP"

echo "[verify] auditing all Mach-O signatures and entitlements inside slim bundle..."
python3 - "$APP" <<'PY'
import base64, os, plistlib, re, subprocess, sys

app = os.path.abspath(sys.argv[1])
sparkle_ver = os.path.join(app, "Contents", "Frameworks", "Sparkle.framework", "Versions", "B")
expected_outer = {
    os.path.abspath(os.path.join(app, "Contents", "Helpers", "node")),
    os.path.abspath(os.path.join(app, "Contents", "Helpers", "vdisplay")),
    os.path.abspath(os.path.join(app, "Contents", "Helpers", "engine-guard")),
    os.path.abspath(os.path.join(app, "Contents", "MacOS", "sb")),
    os.path.abspath(os.path.join(app, "Contents", "MacOS", "StealthBrowser")),
    os.path.abspath(os.path.join(sparkle_ver, "Sparkle")),
    os.path.abspath(os.path.join(sparkle_ver, "Autoupdate")),
    os.path.abspath(os.path.join(sparkle_ver, "Updater.app", "Contents", "MacOS", "Updater")),
    os.path.abspath(os.path.join(sparkle_ver, "XPCServices", "Installer.xpc", "Contents", "MacOS", "Installer")),
    os.path.abspath(os.path.join(sparkle_ver, "XPCServices", "Downloader.xpc", "Contents", "MacOS", "Downloader")),
}
seen_outer = set()
bad = []
checked = 0

for root, _, files in os.walk(app):
    for f in files:
        p = os.path.abspath(os.path.join(root, f))
        if os.path.islink(p):
            continue
        desc = subprocess.check_output(["file", "-b", p], text=True)
        if "Mach-O" not in desc:
            continue
        checked += 1
        seen_outer.add(p)
        info = subprocess.run(["codesign", "-d", "--verbose=4", "--entitlements", "-", p],
                              capture_output=True, text=True)
        combined = info.stdout + "\n" + info.stderr

        if "Signature=adhoc" in combined:
            bad.append(f"ADHOC signature: {p}")
        if "get-task-allow" in combined:
            bad.append(f"Forbidden get-task-allow entitlement: {p}")
        if "TeamIdentifier=3K364SBQT3" not in combined:
            bad.append(f"Missing TeamIdentifier=3K364SBQT3: {p}")
        if not re.search(r"\bflags=0x[0-9a-fA-F]+\([^)]*\bruntime\b", combined):
            bad.append(f"Missing Hardened Runtime flag: {p}")

missing_outer = sorted(expected_outer - seen_outer)
unexpected = sorted(seen_outer - expected_outer)
if missing_outer:
    bad.append("Missing expected outer Mach-O binaries: " + ", ".join(missing_outer))
if unexpected:
    bad.append("Unexpected extra Mach-O binaries inside slim bundle: " + ", ".join(unexpected))

ent_res = subprocess.run(
    ["codesign", "-d", "--entitlements", "-", "--xml", app],
    capture_output=True,
)
if ent_res.returncode != 0:
    bad.append(f"Failed reading outer app entitlements: {ent_res.stderr.decode('utf-8', 'replace').strip()}")
else:
    try:
        app_ent = plistlib.loads(ent_res.stdout)
    except Exception as exc:
        bad.append(f"Failed parsing outer app entitlements plist: {exc}")
    else:
        for key in ("com.apple.security.device.audio-input", "com.apple.security.device.camera"):
            if app_ent.get(key) is not True:
                bad.append(f"Missing or false app entitlement {key} on {app}")

info_plist_path = os.path.join(app, "Contents", "Info.plist")
try:
    with open(info_plist_path, "rb") as fh:
        info_plist = plistlib.load(fh)
    for key in ("NSScreenCaptureUsageDescription", "NSMicrophoneUsageDescription", "NSCameraUsageDescription"):
        val = info_plist.get(key)
        if not isinstance(val, str) or not val.strip():
            bad.append(f"Missing or empty Info.plist usage description {key} in {info_plist_path}")
    feed_url = info_plist.get("SUFeedURL")
    if not isinstance(feed_url, str) or not feed_url.startswith("https://"):
        bad.append(f"Missing or non-HTTPS SUFeedURL in {info_plist_path}: {feed_url!r}")
    pub_key = info_plist.get("SUPublicEDKey")
    if not isinstance(pub_key, str) or not pub_key.strip():
        bad.append(f"Missing SUPublicEDKey in {info_plist_path}")
    else:
        try:
            raw_key = base64.b64decode(pub_key.strip(), validate=True)
            if len(raw_key) != 32:
                bad.append(f"SUPublicEDKey must decode to 32 bytes (got {len(raw_key)}) in {info_plist_path}")
        except Exception as exc:
            bad.append(f"Invalid base64 SUPublicEDKey in {info_plist_path}: {exc}")
    if info_plist.get("SUEnableAutomaticChecks") is not True:
        bad.append(f"Missing or false SUEnableAutomaticChecks in {info_plist_path}")
except Exception as exc:
    bad.append(f"Failed reading Info.plist at {info_plist_path}: {exc}")

if bad:
    print("\n".join(bad), file=sys.stderr)
    sys.exit(1)

print(
    f"✅ Audited {checked} outer Mach-O binaries (all 3K364SBQT3+Hardened Runtime, Sparkle framework, audio-input/camera entitlements & Info.plist usage/appcast keys verified), zero adhoc/get-task-allow, zero embedded Chrome binaries."
)
PY

echo "[verify] checking Sparkle framework rpath & linkage on StealthBrowser..."
otool -L "$APP/Contents/MacOS/StealthBrowser" | grep -Fq "@rpath/Sparkle.framework/" || {
  echo "error: StealthBrowser is not linked against @rpath/Sparkle.framework/" >&2
  exit 1
}
otool -l "$APP/Contents/MacOS/StealthBrowser" | grep -Fq "@loader_path/../Frameworks" || {
  echo "error: StealthBrowser is missing LC_RPATH @loader_path/../Frameworks" >&2
  exit 1
}

echo "[verify] smoke-testing embedded Hardened Runtime node..."
"$APP/Contents/Helpers/node" -e "console.log('✅ embedded node ok:', process.version, process.arch)"
