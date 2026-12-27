# shellcheck shell=bash
# The notarise_* credential variables are set by scripts/release-build.sh
# before it sources this file.
# shellcheck disable=SC2154
# Developer ID signing and notarisation of the macOS desk helper (BOFF-18070).
#
# Sourced by scripts/release-build.sh when MACOS_NOTARISE=true; never run on
# its own. The plan is in the internal BurdenOff/dev repository (not public),
# platform/context/automation/fluidgrids-rpa/MACOS_SIGNING_AND_NOTARISATION.md,
# "The CI change that follows HG-2":
#
#   notarise_begin    import the Developer ID Application certificate into a
#                     throw-away keychain and export MACOS_SIGN_IDENTITY, which
#                     scripts/build-helper.sh signs with (hardened runtime and a
#                     secure timestamp);
#   notarise_app      submit the signed bundle (zipped) to the notary service,
#                     wait for the verdict, staple the ticket to the bundle and
#                     check that Gatekeeper accepts it as "Notarized Developer ID"
#                     from the expected team;
#   notarise_cleanup  delete the keychain, put the keychain search list back and
#                     remove every key file. release-build.sh runs it from its
#                     EXIT trap, so it also runs when anything above fails.
#
# Every failure ends the release (the caller runs with `set -euo pipefail`):
# there is no fallback to an ad-hoc signature. The credentials arrive in the
# notarise_* shell variables that release-build.sh fills from the APPLE_*
# environment before it unsets them, so the TypeScript build, the Swift build
# and every tool below except `security import` and `notarytool` never see
# them. Nothing here prints a credential.

# The Apple Developer team that owns com.vibecontrols.desk-helper. macOS binds
# the person's Accessibility and Screen Recording grants to the bundle id and
# this team (the Developer ID designated requirement), so a certificate from
# any other team would silently cost every user their grants on update. Fail
# instead.
NOTARISE_EXPECTED_TEAM="2DBS3TWXVK"

notarise_work=""
notarise_keychain=""
notarise_saved_keychains=()

notarise_fail() {
  echo "release-build: notarisation: $*" >&2
  exit 1
}

# The name an operator acts on for a credential variable: the reusable
# workflow's APPLE_* input and where release.yml fills it from (a secret of
# the repository's macos-release environment). Names only, never values.
notarise_label() {
  case "$1" in
    notarise_p12) echo "APPLE_DEVELOPER_ID_P12 (secret APPLE_DEVELOPER_ID_P12 of the macos-release environment)" ;;
    notarise_p12_password) echo "APPLE_DEVELOPER_ID_PASSWORD (secret APPLE_DEVELOPER_ID_PASSWORD of the macos-release environment)" ;;
    notarise_key) echo "APPLE_NOTARY_KEY (secret APPLE_NOTARY_KEY of the macos-release environment)" ;;
    notarise_key_id) echo "APPLE_NOTARY_KEY_ID (secret APPLE_NOTARY_KEY_ID of the macos-release environment)" ;;
    notarise_issuer_id) echo "APPLE_NOTARY_ISSUER_ID (secret APPLE_NOTARY_ISSUER_ID of the macos-release environment)" ;;
    *) echo "$1" ;;
  esac
}

# Checks that every credential is present (names only, never values).
notarise_require_credentials() {
  local missing=() name
  for name in notarise_p12 notarise_p12_password notarise_key notarise_key_id notarise_issuer_id; do
    if [[ -z "${!name:-}" ]]; then
      missing+=("$(notarise_label "$name")")
    fi
  done
  if ((${#missing[@]} > 0)); then
    local names
    names="$(printf '%s, ' "${missing[@]}")"
    notarise_fail "MACOS_NOTARISE=true but these are empty: ${names%, }"
  fi
}

# Decodes a base64 credential into a file. Whitespace is dropped first, so a
# value stored with line breaks (as `base64` wraps by default) decodes too.
notarise_decode() {
  local value="$1" out="$2"
  tr -d '[:space:]' <<<"$value" | base64 -d >"$out" 2>/dev/null && [[ -s "$out" ]]
}

notarise_begin() {
  if [[ "$(uname -s)" != "Darwin" ]]; then
    notarise_fail "needs macOS, not $(uname -s)"
  fi
  notarise_require_credentials

  # mktemp -d makes the directory 0700, so the key files below are private.
  notarise_work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/desk-notarise.XXXXXX")"
  notarise_keychain="$notarise_work/signing.keychain-db"
  local kcpw
  kcpw="$(openssl rand -hex 24)"

  # Remember the user keychain search list, so a local run gets its own
  # keychains back (a hosted runner is thrown away anyway).
  local line
  while IFS= read -r line; do
    line="${line#"${line%%[![:space:]]*}"}"
    line="${line#\"}"
    line="${line%\"}"
    if [[ -n "$line" ]]; then
      notarise_saved_keychains+=("$line")
    fi
  done < <(security list-keychains -d user)

  security create-keychain -p "$kcpw" "$notarise_keychain"
  security set-keychain-settings -lut 3600 "$notarise_keychain"
  security unlock-keychain -p "$kcpw" "$notarise_keychain"

  local p12="$notarise_work/id.p12"
  if ! notarise_decode "$notarise_p12" "$p12"; then
    notarise_fail "$(notarise_label notarise_p12) is not valid base64"
  fi
  security import "$p12" -k "$notarise_keychain" -P "$notarise_p12_password" -T /usr/bin/codesign >/dev/null
  rm -f "$p12"
  security set-key-partition-list -S apple-tool:,apple: -s -k "$kcpw" "$notarise_keychain" >/dev/null
  security list-keychains -d user -s "$notarise_keychain"

  local identities
  identities="$(security find-identity -v -p codesigning "$notarise_keychain" |
    sed -n 's/.*"\(Developer ID Application: .*\)"$/\1/p')"
  local count
  count="$(grep -c . <<<"$identities" || true)"
  if [[ "$count" != "1" ]]; then
    notarise_fail "expected one valid Developer ID Application identity in the certificate, found $count"
  fi
  if [[ "$identities" != *"($NOTARISE_EXPECTED_TEAM)" ]]; then
    notarise_fail "the certificate is '$identities', not from team $NOTARISE_EXPECTED_TEAM"
  fi
  export MACOS_SIGN_IDENTITY="$identities"
  echo "release-build: signing with '$MACOS_SIGN_IDENTITY'"
}

# The signature build-helper.sh made must be a Developer ID one from the
# expected team, with the hardened runtime and a secure timestamp (all three
# are notary requirements).
notarise_check_signature() {
  local app="$1" details
  details="$(codesign -dv --verbose=4 "$app" 2>&1)"
  if ! grep -Fxq "TeamIdentifier=$NOTARISE_EXPECTED_TEAM" <<<"$details"; then
    notarise_fail "the helper is not signed by team $NOTARISE_EXPECTED_TEAM"
  fi
  if ! grep -q '^Authority=Developer ID Application: ' <<<"$details"; then
    notarise_fail "the helper is not signed with a Developer ID Application certificate"
  fi
  if ! grep -q '^CodeDirectory .*flags=.*runtime' <<<"$details"; then
    notarise_fail "the helper is not signed with the hardened runtime"
  fi
  if ! grep -q '^Timestamp=' <<<"$details"; then
    notarise_fail "the helper signature has no secure timestamp"
  fi
}

notarise_app() {
  local app="$1"
  notarise_check_signature "$app"

  local zip="$notarise_work/helper.zip" key="$notarise_work/AuthKey.p8"
  ditto -c -k --keepParent "$app" "$zip"
  if ! notarise_decode "$notarise_key" "$key"; then
    notarise_fail "$(notarise_label notarise_key) is not valid base64"
  fi

  local result status=0
  result="$(xcrun notarytool submit "$zip" --key "$key" --key-id "$notarise_key_id" \
    --issuer "$notarise_issuer_id" --wait --timeout 30m --output-format json)" || status=$?
  local verdict id
  verdict="$(jq -r '.status // empty' <<<"$result" 2>/dev/null || true)"
  id="$(jq -r '.id // empty' <<<"$result" 2>/dev/null || true)"
  echo "release-build: notary submission ${id:-(no id)}: ${verdict:-no verdict} (notarytool exit $status)"
  if [[ "$verdict" != "Accepted" ]]; then
    if [[ -n "$id" ]]; then
      # The notary log lists the rejected files and the reasons; it holds no
      # credential.
      xcrun notarytool log "$id" --key "$key" --key-id "$notarise_key_id" \
        --issuer "$notarise_issuer_id" >&2 || true
    fi
    rm -f "$key"
    notarise_fail "the notary service did not accept the helper"
  fi
  rm -f "$key" "$zip"

  xcrun stapler staple "$app"
  xcrun stapler validate "$app"

  local assessment
  assessment="$(spctl --assess -vv --type execute "$app" 2>&1)" ||
    notarise_fail "Gatekeeper rejects the stapled helper: $assessment"
  echo "$assessment"
  if ! grep -q ': accepted$' <<<"$assessment"; then
    notarise_fail "Gatekeeper did not accept the stapled helper"
  fi
  if ! grep -Fxq "source=Notarized Developer ID" <<<"$assessment"; then
    notarise_fail "Gatekeeper accepted the helper, but not as Notarized Developer ID"
  fi
  if ! grep -Fq "($NOTARISE_EXPECTED_TEAM)" <<<"$assessment"; then
    notarise_fail "Gatekeeper names another team than $NOTARISE_EXPECTED_TEAM"
  fi
}

notarise_cleanup() {
  if [[ -n "$notarise_keychain" ]]; then
    if ((${#notarise_saved_keychains[@]} > 0)); then
      security list-keychains -d user -s "${notarise_saved_keychains[@]}" || true
    fi
    security delete-keychain "$notarise_keychain" 2>/dev/null || true
    notarise_keychain=""
  fi
  if [[ -n "$notarise_work" ]]; then
    rm -rf "$notarise_work"
    notarise_work=""
  fi
}
