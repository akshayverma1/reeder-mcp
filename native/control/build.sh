#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
app="$PWD/build/Reeder MCP Control.app"
mkdir -p "$app/Contents/MacOS"
cp native/control/Info.plist "$app/Contents/Info.plist"
xcrun swiftc -module-cache-path "$PWD/build/module-cache" \
  native/control/Accessibility.swift native/control/Picker.swift native/control/FeedEditor.swift \
  native/control/Sidebar.swift native/control/UIBridge.swift native/control/main.swift \
  -o "$app/Contents/MacOS/ReederControl"
codesign --force --sign "${REEDER_SIGN_IDENTITY:--}" "$app"
codesign --verify --strict "$app"
