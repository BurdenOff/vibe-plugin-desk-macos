/**
 * The release must ship the helper app (BOFF-17995, BOFF-18077).
 *
 * The two workflow callers, `.github/workflows/release.yml` and
 * `.github/workflows/pr-check.yml`, are vendored from algoshred/ci-workflows
 * and then carry this repository's own changes: the release builds on a macOS
 * runner with `scripts/release-build.sh`, and every PR runs the same build in
 * a `macos-helper` job. A re-vendor that copies the template over them would
 * drop those changes, and the next release would publish a package without
 * `bin/VibeControls Desk Helper.app` (the agent then reports `providers: 0`).
 *
 * These tests run in `boff sanity`, which is the release's verify command and
 * the PR check, so such a release fails before it builds or publishes anything.
 */
import { describe, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");

type Mapping = Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The mapping at `keys` inside a parsed workflow, or a failed expectation. */
function mappingAt(document: unknown, keys: string[]): Mapping {
  let node: unknown = document;
  for (const key of keys) {
    if (!isMapping(node)) throw new Error(`no mapping above "${key}"`);
    node = node[key];
  }
  if (!isMapping(node)) throw new Error(`"${keys.join(".")}" is not a mapping`);
  return node;
}

const workflow = (name: string): unknown =>
  Bun.YAML.parse(read(`.github/workflows/${name}`));

const steps = (job: Mapping): string[] => {
  const list = job.steps;
  if (!Array.isArray(list)) return [];
  return list
    .filter(isMapping)
    .map((step) => (typeof step.run === "string" ? step.run.trim() : ""));
};

describe("release contract for the helper app", () => {
  it("builds the release on macOS with scripts/release-build.sh", () => {
    const publish = mappingAt(workflow("release.yml"), [
      "jobs",
      "publish",
      "with",
    ]);
    expect(String(publish["runs-on"])).toMatch(/^macos-/);
    expect(publish["build-command"]).toBe("bash scripts/release-build.sh");
    expect(publish["verify-command"]).toBe(
      "./node_modules/.bin/boff sanity --force",
    );
  });

  it("signs the release, so the plugin signature covers the helper", () => {
    const publish = mappingAt(workflow("release.yml"), [
      "jobs",
      "publish",
      "with",
    ]);
    expect(String(publish["signing-key-id"])).toContain(
      "VIBE_PLUGIN_SIGNING_KEY_ID",
    );
  });

  it("passes the Apple notarisation inputs to the release build (BOFF-18070)", () => {
    const publish = mappingAt(workflow("release.yml"), ["jobs", "publish"]);
    const inputs = mappingAt(publish, ["with"]);
    expect(inputs["macos-notarise"]).toBe(true);
    const secrets = mappingAt(publish, ["secrets"]);
    for (const name of [
      "APPLE_DEVELOPER_ID_P12",
      "APPLE_DEVELOPER_ID_PASSWORD",
      "APPLE_NOTARY_KEY",
      "APPLE_NOTARY_KEY_ID",
      "APPLE_NOTARY_ISSUER_ID",
    ]) {
      expect(secrets[name]).toBe(`\${{ secrets.${name} }}`);
    }
  });

  it("fails the release before the build unless notarisation is configured (BOFF-18070)", () => {
    const jobs = mappingAt(workflow("release.yml"), ["jobs"]);
    const gate = mappingAt(jobs, ["notarisation-gate"]);
    const publish = mappingAt(jobs, ["publish"]);
    const needs = publish.needs;
    expect(Array.isArray(needs) ? needs : [needs]).toContain(
      "notarisation-gate",
    );
    const list = Array.isArray(gate.steps) ? gate.steps.filter(isMapping) : [];
    expect(list).toHaveLength(1);
    const step = list[0];
    if (step === undefined) throw new Error("notarisation-gate has no step");
    const env = mappingAt(step, ["env"]);
    expect(env.MACOS_NOTARISE).toBe("${{ vars.MACOS_NOTARISE }}");
    const run = typeof step.run === "string" ? step.run : "";
    expect(run).toContain('if [ "${MACOS_NOTARISE:-}" != "true" ]; then');
    for (const name of [
      "APPLE_DEVELOPER_ID_P12",
      "APPLE_DEVELOPER_ID_PASSWORD",
      "APPLE_NOTARY_KEY",
      "APPLE_NOTARY_KEY_ID",
      "APPLE_NOTARY_ISSUER_ID",
    ]) {
      expect(env[name]).toBe(`\${{ secrets.${name} }}`);
      expect(run).toContain(name);
    }
    expect(run).toContain("exit 1");
    // The gate never echoes a secret value, only names.
    expect(run).not.toMatch(/echo[^\n]*\$\{?APPLE_/);
  });

  it("refuses an ad-hoc release build under release.yml (BOFF-18070)", () => {
    // Run a copy of the script in an empty directory, so that when the guard
    // lets it through it fails at `bun run build` without touching this
    // checkout.
    const sandbox = mkdtempSync(join(tmpdir(), "release-build-"));
    try {
      mkdirSync(join(sandbox, "scripts"));
      const copy = join(sandbox, "scripts", "release-build.sh");
      copyFileSync(join(root, "scripts", "release-build.sh"), copy);
      const run = (workflowRef: string, notarise: string) => {
        const result = Bun.spawnSync(["bash", copy], {
          cwd: sandbox,
          env: {
            PATH: process.env.PATH ?? "",
            HOME: sandbox,
            GITHUB_ACTIONS: "true",
            GITHUB_WORKFLOW_REF: workflowRef,
            MACOS_NOTARISE: notarise,
          },
        });
        return { code: result.exitCode, stderr: result.stderr.toString() };
      };
      const refusal = "a release must be notarised";
      const release = run(
        "Algoshred/vibe-plugin-desk-macos/.github/workflows/release.yml@refs/heads/main",
        "false",
      );
      expect(release.code).toBe(1);
      expect(release.stderr).toContain(refusal);
      // The PR check builds ad hoc on purpose and must get past the guard.
      const prCheck = run(
        "Algoshred/vibe-plugin-desk-macos/.github/workflows/pr-check.yml@refs/pull/1/merge",
        "false",
      );
      expect(prCheck.stderr).not.toContain(refusal);
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("the vendored reusable workflow hands the Apple secrets to the build command only", () => {
    const reusable = workflow("ci-workflows--node-lib-release.yml");
    const call = mappingAt(reusable, ["on", "workflow_call"]);
    expect(mappingAt(call, ["inputs", "macos-notarise"]).default).toBe(false);
    const build = mappingAt(reusable, ["jobs", "build"]);
    const list = Array.isArray(build.steps)
      ? build.steps.filter(isMapping)
      : [];
    const users = list
      .filter((step) => JSON.stringify(step).includes("secrets.APPLE_"))
      .map((step) => step.name);
    expect(users).toEqual(["Check the Apple notarisation secrets", "Build"]);
    const buildStep = list.find((step) => step.name === "Build");
    expect(isMapping(buildStep?.env) && buildStep.env.MACOS_NOTARISE).toBe(
      "${{ inputs.macos-notarise }}",
    );
    const publishJob = JSON.stringify(mappingAt(reusable, ["jobs", "publish"]));
    expect(publishJob).not.toContain("APPLE_");
  });

  it("notarises through scripts/macos-notarise.sh and fails closed", () => {
    const script = read("scripts/release-build.sh");
    expect(script).toContain('source "$root/scripts/macos-notarise.sh"');
    expect(script).toContain("trap cleanup EXIT");
    expect(script).toContain('"$app/Contents/CodeResources"');
    const notarise = read("scripts/macos-notarise.sh");
    for (const part of [
      "security create-keychain",
      "security delete-keychain",
      "xcrun notarytool submit",
      "--wait",
      "xcrun stapler staple",
      "xcrun stapler validate",
      "spctl --assess -vv --type execute",
      "source=Notarized Developer ID",
      'NOTARISE_EXPECTED_TEAM="2DBS3TWXVK"',
    ]) {
      expect(notarise).toContain(part);
    }
  });

  it("runs the release build on macOS in every PR and gates on it", () => {
    const jobs = mappingAt(workflow("pr-check.yml"), ["jobs"]);
    const helper = mappingAt(jobs, ["macos-helper"]);
    expect(String(helper["runs-on"])).toMatch(/^macos-/);
    expect(steps(helper)).toContain("bash scripts/release-build.sh");
    const gate = mappingAt(jobs, ["pr-gate"]);
    expect(gate.needs).toContain("macos-helper");
  });

  it("packs the helper bundle and the plugin signature", () => {
    const manifest: unknown = JSON.parse(read("package.json"));
    const files = isMapping(manifest) ? manifest.files : undefined;
    expect(files).toContain("bin/VibeControls Desk Helper.app/**");
    expect(files).toContain("vibe-plugin.sig.json");
  });

  it("refuses to finish a release build that would pack an incomplete helper", () => {
    const script = read("scripts/release-build.sh");
    for (const part of [
      "$app/Contents/Info.plist",
      "$app/Contents/MacOS/vibe-desk-macos-helper",
      "$app/Contents/_CodeSignature/CodeResources",
    ]) {
      expect(script).toContain(part);
    }
    expect(script).toContain("for arch in arm64 x86_64");
    expect(script).toContain('app="bin/VibeControls Desk Helper.app"');
  });
});
