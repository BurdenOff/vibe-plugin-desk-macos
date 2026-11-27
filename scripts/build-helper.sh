#!/usr/bin/env bash
# Build the macOS desk helper as a universal binary into bin/.
# macOS only (needs Xcode command line tools, Swift 5.9+, macOS 14 SDK).
# The release job then code-signs it with the Developer ID certificate and
# notarizes it before the package is signed (BOFF-16561) and published.
set -euo pipefail
if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-helper: the helper builds only on macOS" >&2
  exit 1
fi
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root/native/DeskHelper"
swift build -c release --arch arm64 --arch x86_64
mkdir -p "$root/bin"
cp "$(swift build -c release --arch arm64 --arch x86_64 --show-bin-path)/DeskHelper" "$root/bin/vibe-desk-macos-helper"
chmod 0755 "$root/bin/vibe-desk-macos-helper"
echo "built $root/bin/vibe-desk-macos-helper"
