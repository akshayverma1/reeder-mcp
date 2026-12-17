#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
root="$PWD"
build="$root/build"
core="$build/realm-core-5.23.9"
archive="$build/realm-core-5.23.9.tar.gz"
expected=6e5d615317e8948304f34419a1a3abdacd6ec272ce84f8b8ee87f6d6ecd5fcbb

mkdir -p "$build"
if [[ ! -f "$archive" ]]; then
  curl --fail --location --silent --show-error \
    https://codeload.github.com/realm/realm-core/tar.gz/refs/tags/v5.23.9 -o "$archive.download"
  mv "$archive.download" "$archive"
fi
printf '%s  %s\n' "$expected" "$archive" | shasum -a 256 -c -
if [[ ! -f "$core/Package.swift.original" ]]; then
  tar -xzf "$archive" -C "$build"
  cp "$core/Package.swift" "$core/Package.swift.original"
fi

# The archived package defaults to an automatic library. Link it statically into the app.
cp "$core/Package.swift.original" "$core/Package.swift"
python3 - "$core/Package.swift" <<'PY'
from pathlib import Path
import sys
p = Path(sys.argv[1])
s = p.read_text()
old = 'name: "RealmCore",\n            targets:'
if s.count(old) != 1:
    raise SystemExit("Unexpected archived Realm package manifest")
p.write_text(s.replace(old, 'name: "RealmCore",\n            type: .static,\n            targets:'))
PY

export CLANG_MODULE_CACHE_PATH="$build/module-cache"
swift_build=(swift build --package-path "$core" --scratch-path "$build/core-xcode-build"
  --cache-path "$build/swift-cache" --security-path "$build/swift-security"
  --config-path "$build/swift-config")
"${swift_build[@]}" --product RealmCore --jobs 6
library_dir=$("${swift_build[@]}" --show-bin-path)

app="$build/Reeder Snapshot Reader.app"
mkdir -p "$app/Contents/MacOS"
cp native/Info.plist "$app/Contents/Info.plist"
xcrun clang++ -c -std=c++14 -fobjc-arc -I "$core/src" \
  -DREALM_NO_CONFIG -DREALM_VERSION_MAJOR=5 -DREALM_VERSION_MINOR=23 -DREALM_VERSION_PATCH=9 \
  -DREALM_ENABLE_ASSERTIONS=1 -DREALM_ENABLE_ENCRYPTION=1 \
  native/RealmSnapshot.mm -o "$build/RealmSnapshot.o"
xcrun swiftc native/SnapshotReader.swift "$build/RealmSnapshot.o" "$library_dir/libRealmCore.a" \
  -import-objc-header native/RealmSnapshot.h -lc++ -framework CoreFoundation \
  -o "$app/Contents/MacOS/ReederSnapshotReader"
codesign --force --sign "${REEDER_SIGN_IDENTITY:--}" --entitlements native/Reader.entitlements "$app"
codesign --verify --strict "$app"
