/**
 * Developer ID signing and notarisation in the release build (BOFF-18070).
 *
 * `scripts/release-build.sh` and `scripts/macos-notarise.sh` run here against
 * stand-in Apple tools (security, codesign, xcrun, spctl, ditto, lipo), a
 * stand-in `bun`/`npm` and a stand-in `scripts/build-helper.sh`, all of which
 * log their arguments and which APPLE_* variables they could see. The tests
 * pin the plan in MACOS_SIGNING_AND_NOTARISATION.md of the internal
 * BurdenOff/dev repository: a
 * throw-away keychain that is always deleted, fail closed (never an ad-hoc
 * fallback), notarytool submit --wait, staple, stapler validate, Gatekeeper
 * "Notarized Developer ID" from team 2DBS3TWXVK, and credentials that never
 * reach the build tools or the log.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repo = join(import.meta.dir, "..", "..");
const APP = "bin/VibeControls Desk Helper.app";
const IDENTITY =
  "Developer ID Application: Burdenoff Consultancy Services Private Limited (2DBS3TWXVK)";
const P12 = "fake-p12-bytes-0123456789";
const P8 = "-----BEGIN PRIVATE KEY-----fake-p8-----END PRIVATE KEY-----";
const SECRETS: Record<string, string> = {
  APPLE_DEVELOPER_ID_P12: Buffer.from(P12).toString("base64"),
  APPLE_DEVELOPER_ID_PASSWORD: "p12-password-value",
  APPLE_NOTARY_KEY: Buffer.from(P8).toString("base64"),
  APPLE_NOTARY_KEY_ID: "KEYIDVALUE1",
  APPLE_NOTARY_ISSUER_ID: "00000000-1111-2222-3333-444444444444",
};

const GOOD_SIGNATURE = [
  "Identifier=com.vibecontrols.desk-helper",
  "CodeDirectory v=20500 size=1597 flags=0x10000(runtime) hashes=43+7 location=embedded",
  `Authority=${IDENTITY}`,
  "Authority=Developer ID Certification Authority",
  "Authority=Apple Root CA",
  "Timestamp=3 Dec 2026 at 10:00:00",
  "TeamIdentifier=2DBS3TWXVK",
].join("\n");

const GOOD_SPCTL = [
  `/x/${APP}: accepted`,
  "source=Notarized Developer ID",
  `origin=${IDENTITY}`,
].join("\n");

// Logs "<tool> <args> | apple=<APPLE_* names it could see>".
const LOG_PREFIX = `#!/usr/bin/env bash
apple="$(env | grep -o '^APPLE_[A-Z_]*' | sort | tr '\\n' ',' || true)"
echo "$(basename "$0") $* | apple=$apple" >> "$FAKE_LOG"
`;

const TOOLS: Record<string, string> = {
  uname: `${LOG_PREFIX}echo "\${FAKE_UNAME:-Darwin}"\n`,
  bun: LOG_PREFIX,
  openssl: `${LOG_PREFIX}echo 0123456789abcdef0123456789abcdef0123456789abcdef\n`,
  lipo: `${LOG_PREFIX}echo "x86_64 arm64"\n`,
  ditto: `${LOG_PREFIX}: > "\${@: -1}"\n`,
  security: `${LOG_PREFIX}
case "$1" in
  list-keychains)
    if [ "$#" -eq 3 ]; then echo '    "/Users/runner/Library/Keychains/login.keychain-db"'; fi ;;
  import)
    if [ "$(cat "$2")" = "$FAKE_P12" ]; then echo "p12-ok" >> "$FAKE_LOG"; fi ;;
  find-identity)
    printf '%b\\n' "$FAKE_IDENTITIES"
    echo "     1 valid identities found" ;;
esac
`,
  codesign: `${LOG_PREFIX}
case "$*" in
  "-dv --verbose=4 "*) printf '%s\\n' "$FAKE_SIGNATURE" >&2 ;;
  "-d --verbose=2 "*) echo "Identifier=com.vibecontrols.desk-helper" >&2 ;;
esac
`,
  xcrun: `${LOG_PREFIX}
if [ "$1 $2" = "notarytool submit" ]; then
  prev=""
  for a in "$@"; do
    if [ "$prev" = "--key" ] && [ "$(cat "$a")" = "$FAKE_P8" ]; then echo "p8-ok" >> "$FAKE_LOG"; fi
    prev="$a"
  done
  echo "$FAKE_NOTARY_JSON"
  exit "\${FAKE_NOTARY_EXIT:-0}"
fi
if [ "$1 $2" = "stapler staple" ]; then : > "\${@: -1}/Contents/CodeResources"; fi
`,
  spctl: `${LOG_PREFIX}printf '%s\\n' "$FAKE_SPCTL" >&2\nexit "\${FAKE_SPCTL_EXIT:-0}"\n`,
  npm: `${LOG_PREFIX}
find bin -type f | jq -R . | jq -s '[{files: map({path: .})}]'
`,
};

const FAKE_BUILD_HELPER = `#!/usr/bin/env bash
apple="$(env | grep -o '^APPLE_[A-Z_]*' | sort | tr '\\n' ',' || true)"
echo "build-helper identity=\${MACOS_SIGN_IDENTITY:--} | apple=$apple" >> "$FAKE_LOG"
app="bin/VibeControls Desk Helper.app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/_CodeSignature"
: > "$app/Contents/Info.plist"
: > "$app/Contents/MacOS/vibe-desk-macos-helper"
: > "$app/Contents/_CodeSignature/CodeResources"
`;

let scratch = "";
let root = "";
let bin = "";
let runnerTemp = "";
let log = "";

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "desk-notarise-test-"));
  root = join(scratch, "repo");
  bin = join(scratch, "bin");
  runnerTemp = join(scratch, "runner-temp");
  log = join(scratch, "log.txt");
  for (const dir of [join(root, "scripts"), bin, runnerTemp]) {
    mkdirSync(dir, { recursive: true });
  }
  for (const script of ["release-build.sh", "macos-notarise.sh"]) {
    copyFileSync(join(repo, "scripts", script), join(root, "scripts", script));
  }
  writeFileSync(join(root, "scripts", "build-helper.sh"), FAKE_BUILD_HELPER);
  writeFileSync(log, "");
  for (const [name, body] of Object.entries(TOOLS)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  output: string;
  log: string[];
}

function run(env: Record<string, string>): Run {
  const r = spawnSync("bash", [join(root, "scripts", "release-build.sh")], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: scratch,
      RUNNER_TEMP: runnerTemp,
      FAKE_LOG: log,
      FAKE_P12: P12,
      FAKE_P8: P8,
      FAKE_IDENTITIES: `  1) 0123456789ABCDEF0123456789ABCDEF01234567 "${IDENTITY}"`,
      FAKE_SIGNATURE: GOOD_SIGNATURE,
      FAKE_NOTARY_JSON:
        '{"id":"11111111-2222-3333-4444-555555555555","status":"Accepted","message":"Processing complete"}',
      FAKE_SPCTL: GOOD_SPCTL,
      ...env,
    },
  });
  return {
    status: r.status,
    output: `${r.stdout}${r.stderr}`,
    log: readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

const notarised = (extra: Record<string, string> = {}): Run =>
  run({ MACOS_NOTARISE: "true", ...SECRETS, ...extra });

const calls = (r: Run, tool: string): string[] =>
  r.log.filter((line) => line.startsWith(`${tool} `));

function expectNoSecretIn(text: string): void {
  for (const value of [...Object.values(SECRETS), P12, P8]) {
    expect(text).not.toContain(value);
  }
}

function expectKeychainGone(r: Run): void {
  expect(
    calls(r, "security").some((l) => l.startsWith("security delete-keychain")),
  ).toBe(true);
  expect(readdirSync(runnerTemp)).toEqual([]);
}

describe("release-build.sh without MACOS_NOTARISE", () => {
  it("signs ad hoc and never touches a keychain or the notary service", () => {
    const r = run({ ...SECRETS });
    expect(r.status).toBe(0);
    expect(r.output).toContain("are ready to sign and pack");
    expect(r.output).not.toContain("notarised");
    expect(calls(r, "security")).toEqual([]);
    expect(calls(r, "xcrun")).toEqual([]);
    expect(calls(r, "build-helper")).toEqual([
      "build-helper identity=- | apple=",
    ]);
  });

  it("keeps the Apple credentials away from every build tool", () => {
    const r = run({ ...SECRETS, MACOS_NOTARISE: "false" });
    expect(r.status).toBe(0);
    for (const line of r.log) expect(line).not.toMatch(/apple=APPLE_/);
  });

  it("refuses a MACOS_NOTARISE value other than true or false", () => {
    const r = run({ MACOS_NOTARISE: "yes" });
    expect(r.status).toBe(1);
    expect(r.output).toContain("MACOS_NOTARISE must be 'true' or 'false'");
    expect(calls(r, "bun")).toEqual([]);
  });
});

describe("release-build.sh with MACOS_NOTARISE=true", () => {
  it("imports, signs, notarises, staples and checks in that order", () => {
    const r = notarised();
    expect(r.status).toBe(0);
    expect(r.output).toContain("Developer ID, notarised and stapled");

    const order = [
      "security create-keychain",
      "security import",
      "p12-ok",
      "security list-keychains -d user -s",
      "security find-identity -v -p codesigning",
      "bun run build",
      `build-helper identity=${IDENTITY}`,
      "codesign -dv --verbose=4",
      "ditto -c -k --keepParent",
      "xcrun notarytool submit",
      "p8-ok",
      "xcrun stapler staple",
      "xcrun stapler validate",
      "spctl --assess -vv --type execute",
      "codesign --verify --strict",
      "npm pack --dry-run",
      "security delete-keychain",
    ];
    let at = -1;
    for (const step of order) {
      const next = r.log.findIndex((l, i) => i > at && l.startsWith(step));
      expect(`${step}: ${next > at}`).toBe(`${step}: true`);
      at = next;
    }

    const submit = calls(r, "xcrun").find((l) => l.includes("submit"))!;
    for (const part of [
      "--key-id KEYIDVALUE1",
      `--issuer ${SECRETS.APPLE_NOTARY_ISSUER_ID}`,
      "--wait",
      "--timeout 30m",
    ]) {
      expect(submit).toContain(part);
    }
    expect(r.output).toContain("source=Notarized Developer ID");
  });

  it("never hands the credentials to the build tools and never prints them", () => {
    const r = notarised();
    expect(r.status).toBe(0);
    for (const line of r.log) expect(line).not.toMatch(/apple=APPLE_/);
    expectNoSecretIn(r.output);
  });

  it("deletes the keychain and the key files and restores the search list", () => {
    const r = notarised();
    expect(r.status).toBe(0);
    expectKeychainGone(r);
    expect(
      calls(r, "security").filter((l) =>
        l.includes("list-keychains -d user -s"),
      ),
    ).toEqual([
      expect.stringContaining("signing.keychain-db"),
      expect.stringContaining(
        "/Users/runner/Library/Keychains/login.keychain-db",
      ),
    ]);
  });

  it("requires the stapled ticket in the package", () => {
    const xcrun = readFileSync(join(bin, "xcrun"), "utf8");
    writeFileSync(
      join(bin, "xcrun"),
      xcrun.replace(': > "${@: -1}/Contents/CodeResources"', ":"),
    );
    const r = notarised();
    expect(r.status).toBe(1);
    expect(r.output).toContain("Contents/CodeResources");
    expectKeychainGone(r);
  });

  it("fails before the build when a credential is missing, naming it only", () => {
    const r = notarised({
      APPLE_NOTARY_KEY: "",
      APPLE_DEVELOPER_ID_PASSWORD: "",
    });
    expect(r.status).toBe(1);
    expect(r.output).toContain(
      "these are empty: APPLE_DEVELOPER_ID_PASSWORD (secret APPLE_DEVELOPER_ID_PASSWORD of the macos-release environment), APPLE_NOTARY_KEY (secret APPLE_NOTARY_KEY of the macos-release environment)",
    );
    expect(calls(r, "bun")).toEqual([]);
    expect(calls(r, "security")).toEqual([]);
    expectNoSecretIn(r.output);
  });

  it("refuses to run anywhere but macOS", () => {
    const r = notarised({ FAKE_UNAME: "Linux" });
    expect(r.status).toBe(1);
    expect(r.output).toContain("needs macOS, not Linux");
    expect(calls(r, "bun")).toEqual([]);
  });

  it("refuses a certificate from another team", () => {
    const r = notarised({
      FAKE_IDENTITIES:
        '  1) ABC "Developer ID Application: Someone Else (ZZZZZZZZZZ)"',
    });
    expect(r.status).toBe(1);
    expect(r.output).toContain("not from team 2DBS3TWXVK");
    expect(calls(r, "bun")).toEqual([]);
    expectKeychainGone(r);
  });

  it("refuses a certificate with no or several Developer ID identities", () => {
    const none = notarised({
      FAKE_IDENTITIES: '  1) ABC "Apple Development: X (2DBS3TWXVK)"',
    });
    expect(none.status).toBe(1);
    expect(none.output).toContain("found 0");
    const two = notarised({
      FAKE_IDENTITIES: `  1) A "${IDENTITY}"\\n  2) B "${IDENTITY}"`,
    });
    expect(two.status).toBe(1);
    expect(two.output).toContain("found 2");
    expectKeychainGone(two);
  });

  it("refuses a P12 that is not base64", () => {
    const r = notarised({ APPLE_DEVELOPER_ID_P12: "%%%not base64%%%" });
    expect(r.status).toBe(1);
    expect(r.output).toContain(
      "APPLE_DEVELOPER_ID_P12 (secret APPLE_DEVELOPER_ID_P12 of the macos-release environment) is not valid base64",
    );
    expectKeychainGone(r);
  });

  it("refuses a notary key that is not base64, naming where its secret lives", () => {
    const r = notarised({ APPLE_NOTARY_KEY: "%%%not base64%%%" });
    expect(r.status).toBe(1);
    expect(r.output).toContain(
      "APPLE_NOTARY_KEY (secret APPLE_NOTARY_KEY of the macos-release environment) is not valid base64",
    );
    expect(calls(r, "xcrun")).toEqual([]);
    expectNoSecretIn(r.output);
    expectKeychainGone(r);
  });

  it("accepts credentials stored as base64 wrapped over several lines", () => {
    const wrap = (value: string): string =>
      (
        Buffer.from(value)
          .toString("base64")
          .match(/.{1,8}/g) ?? []
      ).join("\n");
    const r = notarised({
      APPLE_DEVELOPER_ID_P12: wrap(P12),
      APPLE_NOTARY_KEY: `${wrap(P8)}\n`,
    });
    expect(r.status).toBe(0);
    expect(r.log).toContain("p12-ok");
    expect(r.log).toContain("p8-ok");
    expectNoSecretIn(r.output);
  });

  for (const [what, drop, message] of [
    ["a secure timestamp", "Timestamp=", "no secure timestamp"],
    ["the hardened runtime", "flags=0x10000(runtime)", "hardened runtime"],
    ["the expected team", "TeamIdentifier=2DBS3TWXVK", "not signed by team"],
    [
      "a Developer ID authority",
      `Authority=${IDENTITY}`,
      "Developer ID Application certificate",
    ],
  ] as const) {
    it(`fails when the helper signature lacks ${what}`, () => {
      const r = notarised({
        FAKE_SIGNATURE: GOOD_SIGNATURE.replace(drop, "X="),
      });
      expect(r.status).toBe(1);
      expect(r.output).toContain(message);
      expect(calls(r, "xcrun")).toEqual([]);
      expectKeychainGone(r);
    });
  }

  it("fails and prints the notary log when the submission is rejected", () => {
    const r = notarised({
      FAKE_NOTARY_JSON:
        '{"id":"9999","status":"Invalid","message":"Processing complete"}',
      FAKE_NOTARY_EXIT: "1",
    });
    expect(r.status).toBe(1);
    expect(r.output).toContain("notary submission 9999: Invalid");
    expect(r.output).toContain("did not accept the helper");
    expect(
      calls(r, "xcrun").some((l) => l.startsWith("xcrun notarytool log 9999")),
    ).toBe(true);
    expect(calls(r, "xcrun").some((l) => l.includes("stapler"))).toBe(false);
    expectKeychainGone(r);
    expectNoSecretIn(r.output);
  });

  it("fails when notarytool gives no verdict", () => {
    const r = notarised({
      FAKE_NOTARY_JSON: "Error: HTTP 401",
      FAKE_NOTARY_EXIT: "69",
    });
    expect(r.status).toBe(1);
    expect(r.output).toContain("no verdict");
    expectKeychainGone(r);
  });

  it("fails when Gatekeeper rejects the stapled helper", () => {
    const r = notarised({
      FAKE_SPCTL: `/x/${APP}: rejected`,
      FAKE_SPCTL_EXIT: "3",
    });
    expect(r.status).toBe(1);
    expect(r.output).toContain("Gatekeeper rejects the stapled helper");
    expectKeychainGone(r);
  });

  it("fails when Gatekeeper accepts it, but not as Notarized Developer ID", () => {
    const r = notarised({
      FAKE_SPCTL: GOOD_SPCTL.replace("Notarized Developer ID", "Developer ID"),
    });
    expect(r.status).toBe(1);
    expect(r.output).toContain("not as Notarized Developer ID");
  });

  it("fails when Gatekeeper names another team", () => {
    const r = notarised({
      FAKE_SPCTL: GOOD_SPCTL.replaceAll("2DBS3TWXVK", "ZZZZZZZZZZ"),
    });
    expect(r.status).toBe(1);
    expect(r.output).toContain("names another team");
  });

  it("leaves no key file behind in RUNNER_TEMP after a run", () => {
    notarised();
    expect(existsSync(join(runnerTemp, "AuthKey.p8"))).toBe(false);
    expect(readdirSync(runnerTemp)).toEqual([]);
  });
});
