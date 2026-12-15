#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$SCRIPT_DIR/PiNotify.app"
CONTENTS_DIR="$APP_DIR/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
BINARY_PATH="$MACOS_DIR/PiNotify"
PLIST_PATH="$CONTENTS_DIR/Info.plist"
TERMINAL_RESOURCES="/System/Applications/Utilities/Terminal.app/Contents/Resources"
TERMINAL_ASSETS="$TERMINAL_RESOURCES/Assets.car"
TERMINAL_ICNS="$TERMINAL_RESOURCES/Terminal.icns"

rm -rf "$APP_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"

/usr/bin/swiftc \
  -O \
  -parse-as-library \
  -framework AppKit \
  -framework UserNotifications \
  -o "$BINARY_PATH" \
  "$SCRIPT_DIR/PiNotify.swift"

if [[ -f "$TERMINAL_ASSETS" ]]; then
  cp -c "$TERMINAL_ASSETS" "$RESOURCES_DIR/Assets.car" 2>/dev/null || cp "$TERMINAL_ASSETS" "$RESOURCES_DIR/Assets.car"
fi
if [[ -f "$TERMINAL_ICNS" ]]; then
  cp -c "$TERMINAL_ICNS" "$RESOURCES_DIR/Terminal.icns" 2>/dev/null || cp "$TERMINAL_ICNS" "$RESOURCES_DIR/Terminal.icns"
fi

cat > "$PLIST_PATH" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>PiNotify</string>
  <key>CFBundleIconName</key>
  <string>Terminal</string>
  <key>CFBundleIconFile</key>
  <string>Terminal</string>
  <key>CFBundleIdentifier</key>
  <string>com.pi.notify</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>Pi Notify</string>
  <key>CFBundleDisplayName</key>
  <string>Pi Notify</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>CFBundleVersion</key>
  <string>4</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppleEventsUsageDescription</key>
  <string>Pi Notify uses Apple Events to focus the matching Ghostty terminal tab when you click a notification.</string>
</dict>
</plist>
PLIST

/usr/bin/codesign --force --deep --sign - "$APP_DIR"
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$LSREGISTER" ]]; then
  "$LSREGISTER" -f "$APP_DIR" >/dev/null 2>&1 || true
fi
echo "Built and signed: $APP_DIR"
