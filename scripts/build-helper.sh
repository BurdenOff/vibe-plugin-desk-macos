#!/usr/bin/env bash
# Build the macOS desk helper as an app bundle in bin/ (BOFF-17995):
#
#   bin/VibeControls Desk Helper.app/Contents/Info.plist
#   bin/VibeControls Desk Helper.app/Contents/MacOS/vibe-desk-macos-helper   (arm64 + x86_64)
#   bin/VibeControls Desk Helper.app/Contents/_CodeSignature/CodeResources
#
# macOS only: it needs the Xcode command line tools (Swift 5.9 or later and the
# macOS 14 SDK). The release job runs it on a macOS runner after the version is
# stamped into package.json and before the plugin signature (BOFF-16561) is
# made, so the plugin signature covers the signed bundle.
#
# Code signing. The bundle is signed with MACOS_SIGN_IDENTITY when it is set
# (a "Developer ID Application" identity in the keychain), otherwise ad hoc
# ("-"). The bundle has its own identifier and name, so macOS lists the
# Accessibility and Screen Recording permissions under "VibeControls Desk
# Helper". An ad-hoc signature has no stable team identity: macOS ties a grant
# to that exact build, so the person grants the permissions again after an
# upgrade. A Developer ID signature (and notarization) removes that: every
# release signs with Developer ID and is notarised by scripts/macos-notarise.sh
# (BOFF-18070); only local builds and the PR check sign ad hoc.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "build-helper: the helper builds only on macOS" >&2
  exit 1
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
app_name="VibeControls Desk Helper"
bundle_id="com.vibecontrols.desk-helper"
executable="vibe-desk-macos-helper"
min_macos="14.0"
identity="${MACOS_SIGN_IDENTITY:--}"

version="$(/usr/bin/plutil -extract version raw -o - "$root/package.json")"
if ! [[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "build-helper: package.json version '$version' is not N.N.N" >&2
  exit 1
fi

cd "$root/native/DeskHelper"
slices=()
# HELPER_ARCHS narrows a local build to one slice (e.g. "x86_64"); releases
# build both.
read -r -a archs <<< "${HELPER_ARCHS:-arm64 x86_64}"
for arch in "${archs[@]}"; do
  scratch=".build/$arch"
  swift build -c release --triple "$arch-apple-macosx$min_macos" --scratch-path "$scratch"
  slices+=("$(swift build -c release --triple "$arch-apple-macosx$min_macos" --scratch-path "$scratch" --show-bin-path)/DeskHelper")
done

app="$root/bin/$app_name.app"
rm -rf "$app" "$root/bin/$executable"
mkdir -p "$app/Contents/MacOS"
lipo -create -output "$app/Contents/MacOS/$executable" "${slices[@]}"
chmod 0755 "$app/Contents/MacOS/$executable"

cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>$bundle_id</string>
  <key>CFBundleName</key>
  <string>$app_name</string>
  <key>CFBundleDisplayName</key>
  <string>$app_name</string>
  <key>CFBundleExecutable</key>
  <string>$executable</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleShortVersionString</key>
  <string>$version</string>
  <key>CFBundleVersion</key>
  <string>$version</string>
  <key>LSMinimumSystemVersion</key>
  <string>$min_macos</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHumanReadableCopyright</key>
  <string>Burdenoff Consultancy Services Pvt. Ltd.</string>
</dict>
</plist>
PLIST
/usr/bin/plutil -lint "$app/Contents/Info.plist"

sign_args=(--force --sign "$identity" --identifier "$bundle_id" --options runtime)
if [[ "$identity" != "-" ]]; then
  sign_args+=(--timestamp)
fi
codesign "${sign_args[@]}" "$app"
codesign --verify --strict --verbose=2 "$app"

lipo -info "$app/Contents/MacOS/$executable"
echo "built $app ($version, signed with ${identity/#-/an ad-hoc signature})"
