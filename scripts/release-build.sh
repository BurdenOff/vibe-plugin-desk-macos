#!/usr/bin/env bash
# The release build (BOFF-17995): the TypeScript build plus the macOS helper
# app, then a check that npm will pack a complete, signed, universal helper.
#
# Runs on a macOS runner as the release workflow's build command, after the
# version is stamped into package.json and before the plugin signature
# (BOFF-16561) is made, so that signature covers the helper bundle. The PR
# check runs it too, so a change that breaks the helper fails before merge.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

app="bin/VibeControls Desk Helper.app"
executable="$app/Contents/MacOS/vibe-desk-macos-helper"

bun run build
bash scripts/build-helper.sh

# Both slices: Apple silicon Macs and Intel Macs (EC2 mac1.metal is Intel).
archs="$(lipo -archs "$executable")"
for arch in arm64 x86_64; do
  if [[ " $archs " != *" $arch "* ]]; then
    echo "release-build: the helper has no $arch slice (it has: $archs)" >&2
    exit 1
  fi
done

codesign --verify --strict --verbose=2 "$app"
identifier="$(codesign -d --verbose=2 "$app" 2>&1 | sed -n 's/^Identifier=//p')"
if [[ "$identifier" != "com.vibecontrols.desk-helper" ]]; then
  echo "release-build: the helper is signed as '$identifier', not com.vibecontrols.desk-helper" >&2
  exit 1
fi

# Every part of the bundle must be in the tarball. A bundle without its
# _CodeSignature fails codesign checks, and one without its executable never
# starts (the plugin then reports the helper missing).
listing="$(mktemp)"
trap 'rm -f "$listing"' EXIT
npm pack --dry-run --json --ignore-scripts | jq -r '.[0].files[].path' | sed 's#^\./##' > "$listing"
for file in \
  "$app/Contents/Info.plist" \
  "$app/Contents/MacOS/vibe-desk-macos-helper" \
  "$app/Contents/_CodeSignature/CodeResources"; do
  if ! grep -Fxq -- "$file" "$listing"; then
    echo "release-build: npm would not pack '$file'" >&2
    exit 1
  fi
done

echo "release-build: dist/ and $app ($archs) are ready to sign and pack"
