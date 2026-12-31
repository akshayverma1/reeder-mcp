#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ "$(uname -s)" != Darwin ]]; then
  printf 'Reeder Classic MCP requires macOS.\n' >&2
  exit 1
fi

if [[ -d /Applications/Xcode.app/Contents/Developer ]]; then
  export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
fi
if ! xcodebuild -version >/dev/null 2>&1; then
  printf 'Install Xcode from the Mac App Store, then open it once to finish setup.\n' >&2
  exit 1
fi
if ! command -v node >/dev/null || ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major < 22 || (major === 22 && minor < 13) ? 1 : 0)' ||
   ! command -v npm >/dev/null; then
  printf 'Install Node.js 22.13 or newer and npm. With Homebrew, run: brew install node\n' >&2
  exit 1
fi
if ! command -v python3 >/dev/null; then
  printf 'Install Python 3 or finish the Xcode command-line tools setup.\n' >&2
  exit 1
fi

mkdir -p build
printf 'Installing the pinned JavaScript dependencies.\n'
npm ci --ignore-scripts --no-audit --no-fund
app="$PWD/build/Reeder Snapshot Reader.app"
if [[ ! -x "$app/Contents/MacOS/ReederSnapshotReader" ]]; then
  printf 'Building the read-only Reeder helper. The first build downloads Realm Core.\n'
  npm run build:native
fi
if [[ ! -x build/reeder-credentials ]]; then
  scripts/reeder-tunnel.sh build-credentials
fi
if [[ ! -x build/launch-reeder-hidden ]]; then
  xcrun swiftc -module-cache-path "$PWD/build/module-cache" native/LaunchReeder.swift -o build/launch-reeder-hidden
fi

printf '%s\n' 'In the reader window, press Command-Shift-G and open:' \
  '~/Library/Containers/com.reederapp.5.macOS/Data/Library/' \
  'Select Application Support and click Save Read-Only Grant.'
open "$app"
