#!/usr/bin/env bash
# The release build (BOFF-17995): the TypeScript build plus the macOS helper
# app, then a check that npm will pack a complete, signed, universal helper.
#
# Runs on a macOS runner as the release workflow's build command, after the
# version is stamped into package.json and before the plugin signature
# (BOFF-16561) is made, so that signature covers the helper bundle. The PR
# check runs it too, so a change that breaks the helper fails before merge.
#
# Developer ID signing and notarisation (BOFF-18070). With MACOS_NOTARISE=true
# (the release workflow sets it from the repository variable of the same name)
# the helper is signed with the Developer ID Application certificate from
# APPLE_DEVELOPER_ID_P12 / APPLE_DEVELOPER_ID_PASSWORD, notarised with the App
# Store Connect key APPLE_NOTARY_KEY / APPLE_NOTARY_KEY_ID /
# APPLE_NOTARY_ISSUER_ID (release.yml fills the certificate pair from the
# organisation secrets MAC_CSC_LINK and MAC_CSC_KEY_PASSWORD, and the three
# notary values from the secrets of the same names in the repository's
# macos-release environment), stapled, and
# checked with Gatekeeper
# (scripts/macos-notarise.sh). Any failure fails the release; it never falls
# back to an ad-hoc signature. Without MACOS_NOTARISE (the PR check, a local
# build) the helper is signed ad hoc, as before; under the release workflow an
# ad-hoc build is refused.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

app="bin/VibeControls Desk Helper.app"
executable="$app/Contents/MacOS/vibe-desk-macos-helper"

notarise="${MACOS_NOTARISE:-false}"
case "$notarise" in
  true | false) ;;
  *)
    echo "release-build: MACOS_NOTARISE must be 'true' or 'false', not '$notarise'" >&2
    exit 1
    ;;
esac

# The release workflow always notarises (BOFF-18070 follow-up). Its
# notarisation-gate job already refuses to start without MACOS_NOTARISE=true
# and the Apple secrets; this check makes sure no release build of this file
# can ever produce an ad-hoc signed helper, even if a later edit to the
# workflow drops the gate. In a reusable workflow GITHUB_WORKFLOW_REF names
# the calling workflow, so this matches release.yml and not the PR check.
if [[ "${GITHUB_ACTIONS:-}" == "true" && "${GITHUB_WORKFLOW_REF:-}" == */.github/workflows/release.yml@* && "$notarise" != "true" ]]; then
  echo "release-build: a release must be notarised, but MACOS_NOTARISE is '$notarise'; refusing to build an ad-hoc signed helper" >&2
  exit 1
fi

# Take the Apple credentials out of the environment before anything else runs,
# so `bun run build`, the Swift build and the npm pack check never see them.
# Only the notarisation steps read these (unexported) shell variables.
notarise_p12="${APPLE_DEVELOPER_ID_P12:-}"
notarise_p12_password="${APPLE_DEVELOPER_ID_PASSWORD:-}"
notarise_key="${APPLE_NOTARY_KEY:-}"
notarise_key_id="${APPLE_NOTARY_KEY_ID:-}"
notarise_issuer_id="${APPLE_NOTARY_ISSUER_ID:-}"
unset APPLE_DEVELOPER_ID_P12 APPLE_DEVELOPER_ID_PASSWORD APPLE_NOTARY_KEY APPLE_NOTARY_KEY_ID APPLE_NOTARY_ISSUER_ID

listing=""
cleanup() {
  if declare -F notarise_cleanup >/dev/null; then
    notarise_cleanup
  fi
  if [[ -n "$listing" ]]; then
    rm -f "$listing"
  fi
}
trap cleanup EXIT

if [[ "$notarise" == "true" ]]; then
  # shellcheck source=scripts/macos-notarise.sh
  source "$root/scripts/macos-notarise.sh"
  notarise_begin
else
  unset notarise_p12 notarise_p12_password notarise_key notarise_key_id notarise_issuer_id
fi

bun run build
bash scripts/build-helper.sh

if [[ "$notarise" == "true" ]]; then
  notarise_app "$app"
  # Only the notary steps needed them.
  unset notarise_p12 notarise_p12_password notarise_key notarise_key_id notarise_issuer_id
fi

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
# starts (the plugin then reports the helper missing). A notarised bundle also
# carries its stapled ticket (Contents/CodeResources), which lets Gatekeeper
# accept it offline.
required=(
  "$app/Contents/Info.plist"
  "$app/Contents/MacOS/vibe-desk-macos-helper"
  "$app/Contents/_CodeSignature/CodeResources"
)
if [[ "$notarise" == "true" ]]; then
  required+=("$app/Contents/CodeResources")
fi
listing="$(mktemp)"
npm pack --dry-run --json --ignore-scripts | jq -r '.[0].files[].path' | sed 's#^\./##' > "$listing"
for file in "${required[@]}"; do
  if ! grep -Fxq -- "$file" "$listing"; then
    echo "release-build: npm would not pack '$file'" >&2
    exit 1
  fi
done

if [[ "$notarise" == "true" ]]; then
  echo "release-build: dist/ and $app ($archs, Developer ID, notarised and stapled) are ready to sign and pack"
else
  echo "release-build: dist/ and $app ($archs) are ready to sign and pack"
fi
