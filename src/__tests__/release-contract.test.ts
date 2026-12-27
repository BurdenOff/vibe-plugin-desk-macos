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

/**
 * The reusable workflow's certificate inputs and the organisation secrets
 * that fill them (BOFF-18070, owner decision 2026-12-03): the secrets the
 * Electron desktop apps already sign with, shared with this repository by
 * name, so a rotation updates one secret per credential.
 */
const ORG_SECRET_SOURCES: Readonly<Record<string, string>> = {
  APPLE_DEVELOPER_ID_P12: "MAC_CSC_LINK",
  APPLE_DEVELOPER_ID_PASSWORD: "MAC_CSC_KEY_PASSWORD",
};

/**
 * The environment that holds the three App Store Connect notary values
 * (BOFF-23460). The organisation copies (APP_STORE_CONNECT_*) are visible to
 * private repositories only, and this plugin is to be public, so the values
 * live in an environment of this repository that only `main` and release
 * tags can use. Its secrets carry the reusable workflow's input names.
 */
const NOTARY_ENVIRONMENT = "macos-release";
const ENVIRONMENT_SECRETS = [
  "APPLE_NOTARY_KEY",
  "APPLE_NOTARY_KEY_ID",
  "APPLE_NOTARY_ISSUER_ID",
] as const;

/** Every Apple input with the secret name the gate reports for it. */
const APPLE_SECRET_SOURCES: Readonly<Record<string, string>> = {
  ...ORG_SECRET_SOURCES,
  ...Object.fromEntries(
    ENVIRONMENT_SECRETS.map((name) => [name, `${NOTARY_ENVIRONMENT}/${name}`]),
  ),
};

/**
 * The release's reusable workflow: a repository-owned copy of the vendored
 * `ci-workflows--node-lib-release.yml` (BOFF-23460). A reusable workflow's job
 * must name an environment itself, and the vendored file may not be edited
 * (its hash is checked), so the copy adds the `build-environment` input and
 * the build job's `environment` line, and nothing else.
 */
const RELEASE_BUILD_WORKFLOW = "release-build-macos.yml";

/** The copy as it must be: the vendored text with exactly those additions. */
function repositoryOwnedReleaseBuild(vendored: string): string {
  const header = [
    "# Repository-owned copy of ci-workflows--node-lib-release.yml (BOFF-23460).",
    "# It differs from that vendored file only by the `build-environment` input and",
    "# the build job's `environment` line, so that the build job can read the",
    "# notary values from this repository's macos-release environment (a reusable",
    "# workflow's job must name the environment itself). The vendored file stays",
    "# unchanged, because its hash is checked. src/__tests__/release-contract.test.ts",
    "# rebuilds this file from the vendored one and fails on any other difference,",
    "# so a re-vendor shows up here. Drop this copy once the ci-workflows reusable",
    "# workflow takes an environment input.",
    "",
  ].join("\n");
  const vendoredLines = vendored.split("\n");
  expect(vendoredLines[0]).toStartWith("# vendored from ");
  expect(vendoredLines[1]).toStartWith(
    "# source: .github/workflows/node-lib-release.yml.",
  );
  const once = (text: string, from: string, to: string): string => {
    expect(text.split(from)).toHaveLength(2);
    return text.replace(from, to);
  };
  const notariseInput = "      macos-notarise:\n        description:";
  const buildJob =
    "  build:\n    name: Build, sign and pack\n    runs-on: ${{ inputs.runs-on || 'ubuntu-latest' }}\n";
  let copy = header + vendoredLines.slice(2).join("\n");
  copy = once(
    copy,
    notariseInput,
    [
      "      build-environment:",
      '        description: "GitHub environment of the build job; its secrets take precedence over secrets of the same name passed by the caller. Empty = no environment."',
      "        required: false",
      "        type: string",
      '        default: ""',
      notariseInput,
    ].join("\n"),
  );
  copy = once(
    copy,
    buildJob,
    `${buildJob}    environment: \${{ inputs.build-environment }}\n`,
  );
  return copy;
}

/** The notarisation gate's step that checks the Apple secrets. */
function gateSecretStep(gate: Mapping): Mapping {
  const list = Array.isArray(gate.steps) ? gate.steps.filter(isMapping) : [];
  const step = list.find(
    (candidate) =>
      candidate.name === "Require MACOS_NOTARISE=true and every Apple secret",
  );
  if (step === undefined)
    throw new Error("notarisation-gate has no secret step");
  return step;
}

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

  it("passes the Apple notarisation inputs to the release build (BOFF-18070, BOFF-23460)", () => {
    const publish = mappingAt(workflow("release.yml"), ["jobs", "publish"]);
    const inputs = mappingAt(publish, ["with"]);
    expect(inputs["macos-notarise"]).toBe(true);
    // The build job runs in the notary environment, whose secrets fill the
    // three notary inputs; the caller passes only the certificate pair.
    expect(inputs["build-environment"]).toBe(NOTARY_ENVIRONMENT);
    const secrets = mappingAt(publish, ["secrets"]);
    for (const [input, source] of Object.entries(ORG_SECRET_SOURCES)) {
      expect(secrets[input]).toBe(`\${{ secrets.${source} }}`);
    }
    // The notary secrets are passed under their own names, so the reusable
    // workflow declares them as received; the build job's environment then
    // supplies the values (an environment secret takes precedence).
    for (const name of ENVIRONMENT_SECRETS) {
      expect(secrets[name]).toBe(`\${{ secrets.${name} }}`);
    }
  });

  it("reads the notary values from the environment, never from the private-only organisation copies (BOFF-23460)", () => {
    const text = read(".github/workflows/release.yml");
    expect(text).not.toMatch(/secrets\.APP_STORE_CONNECT_/);
    // The only APPLE_* secrets read are the environment's three notary
    // values, in the notarisation gate.
    const named = [...text.matchAll(/secrets\.(APPLE_[A-Z_]+)/g)].map(
      (match) => match[1],
    );
    expect([...new Set(named)].sort()).toEqual([...ENVIRONMENT_SECRETS].sort());
    // The expected team stays pinned in the script, not taken from a secret.
    expect(text).not.toContain("secrets.APPLE_TEAM_ID");
    expect(read("scripts/macos-notarise.sh")).toContain(
      'NOTARISE_EXPECTED_TEAM="2DBS3TWXVK"',
    );
  });

  it("fails the release before the build unless notarisation is configured (BOFF-18070)", () => {
    const jobs = mappingAt(workflow("release.yml"), ["jobs"]);
    const gate = mappingAt(jobs, ["notarisation-gate"]);
    const publish = mappingAt(jobs, ["publish"]);
    const needs = publish.needs;
    expect(Array.isArray(needs) ? needs : [needs]).toContain(
      "notarisation-gate",
    );
    expect(gate.environment).toBe(NOTARY_ENVIRONMENT);
    const step = gateSecretStep(gate);
    const env = mappingAt(step, ["env"]);
    expect(env.MACOS_NOTARISE).toBe("${{ vars.MACOS_NOTARISE }}");
    const run = typeof step.run === "string" ? step.run : "";
    expect(run).toContain('if [ "${MACOS_NOTARISE:-}" != "true" ]; then');
    for (const [input, source] of Object.entries(ORG_SECRET_SOURCES)) {
      expect(env[input]).toBe(`\${{ secrets.${source} }}`);
    }
    for (const name of ENVIRONMENT_SECRETS) {
      expect(env[name]).toBe(`\${{ secrets.${name} }}`);
    }
    for (const [input, source] of Object.entries(APPLE_SECRET_SOURCES)) {
      // The gate checks the input and names the secret that fills it.
      expect(run).toContain(`${input}:${source}`);
    }
    expect(run).toContain("exit 1");
    // The gate never echoes a secret value, only names.
    expect(run).not.toMatch(/echo[^\n]*\$\{?!?(APPLE_|MAC_|APP_STORE_|name\b)/);
  });

  it("the notarisation gate names the empty organisation secrets, never a value (BOFF-18070)", () => {
    const gate = mappingAt(workflow("release.yml"), [
      "jobs",
      "notarisation-gate",
    ]);
    const step = gateSecretStep(gate);
    if (typeof step.run !== "string") {
      throw new Error("notarisation-gate has no run step");
    }
    const script = step.run;
    const sentinel = "do-not-print-this-value";
    const gateRun = (notarise: string, filled: readonly string[]) => {
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "",
        MACOS_NOTARISE: notarise,
      };
      for (const input of filled) env[input] = sentinel;
      const result = Bun.spawnSync(["bash", "-c", script], { env });
      return {
        code: result.exitCode,
        out: result.stdout.toString() + result.stderr.toString(),
      };
    };
    const inputs = Object.keys(APPLE_SECRET_SOURCES);

    const off = gateRun("false", inputs);
    expect(off.code).toBe(1);
    expect(off.out).toContain("MACOS_NOTARISE");

    const partial = gateRun(
      "true",
      inputs.filter((input) => input !== "APPLE_NOTARY_KEY"),
    );
    expect(partial.code).toBe(1);
    expect(partial.out).toContain("macos-release/APPLE_NOTARY_KEY");
    expect(partial.out).not.toContain("MAC_CSC_LINK");
    expect(partial.out).not.toContain(sentinel);

    const none = gateRun("true", []);
    expect(none.code).toBe(1);
    for (const source of Object.values(APPLE_SECRET_SOURCES)) {
      expect(none.out).toContain(source);
    }

    const all = gateRun("true", inputs);
    expect(all.code).toBe(0);
    expect(all.out).toContain("Notarisation is configured.");
    expect(all.out).not.toContain(sentinel);
  });

  it("refuses a release tag that is not on main before it checks any secret (BOFF-23460)", () => {
    const gate = mappingAt(workflow("release.yml"), [
      "jobs",
      "notarisation-gate",
    ]);
    const list = Array.isArray(gate.steps) ? gate.steps.filter(isMapping) : [];
    const first = list[0];
    if (first === undefined) throw new Error("notarisation-gate has no step");
    expect(first.if).toBe("github.ref_type == 'tag'");
    const run = typeof first.run === "string" ? first.run : "";
    expect(run).toContain("compare/main...${SHA}");
    expect(run).toContain("behind | identical)");
    expect(run).toContain("exit 1");
    expect(JSON.stringify(first)).not.toContain("secrets.");
  });

  it("offers a dry run that publishes, tags and releases nothing (BOFF-23460)", () => {
    const document = workflow("release.yml");
    const dispatch = mappingAt(document, ["on", "workflow_dispatch", "inputs"]);
    const dryRun = mappingAt(dispatch, ["dry-run"]);
    expect(dryRun.type).toBe("boolean");
    expect(dryRun.default).toBe(false);
    for (const job of ["publish", "finalize"]) {
      expect(mappingAt(document, ["jobs", job, "with"])["dry-run"]).toBe(
        "${{ inputs.dry-run == true }}",
      );
    }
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

  it("the release's reusable workflow hands the Apple secrets to the build command only", () => {
    const reusable = workflow(RELEASE_BUILD_WORKFLOW);
    const call = mappingAt(reusable, ["on", "workflow_call"]);
    expect(mappingAt(call, ["inputs", "macos-notarise"]).default).toBe(false);
    expect(mappingAt(call, ["inputs", "build-environment"]).default).toBe("");
    const build = mappingAt(reusable, ["jobs", "build"]);
    expect(build.environment).toBe("${{ inputs.build-environment }}");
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
    // Only the build job names an environment; the publish job (npm) never
    // runs in the notary environment.
    expect(
      mappingAt(reusable, ["jobs", "publish"]).environment,
    ).toBeUndefined();
  });

  it("the release calls the repository-owned copy, which differs from the vendored reusable workflow only by the environment (BOFF-23460)", () => {
    const publish = mappingAt(workflow("release.yml"), ["jobs", "publish"]);
    expect(publish.uses).toBe(`./.github/workflows/${RELEASE_BUILD_WORKFLOW}`);
    const vendored = read(
      ".github/workflows/ci-workflows--node-lib-release.yml",
    );
    const copy = read(`.github/workflows/${RELEASE_BUILD_WORKFLOW}`);
    expect(copy).toBe(repositoryOwnedReleaseBuild(vendored));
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
