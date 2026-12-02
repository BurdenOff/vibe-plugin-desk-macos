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
import { readFileSync } from "node:fs";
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
