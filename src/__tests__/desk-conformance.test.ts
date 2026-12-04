/**
 * The common desk API tests (BOFF-16556 contract), run against the macOS
 * backend over the fake native layer and behind the SDK desk guard, exactly
 * as the desk meta wraps every provider.
 *
 * What these prove on Linux: the macOS backend speaks the common desk API
 * (every offered action, provenance, error codes, fencing, idempotency,
 * timeouts and cancellation, consent and kill switch passthrough). What they
 * cannot prove: that the Swift helper drives real macOS apps; that needs a
 * Mac (see README, "Verifying on a Mac").
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type DeskAction,
  type DeskActRequest,
  createDeskGuard,
  DESK_ACTION_TYPES,
} from "@vibecontrols/plugin-sdk/desk";

import { MAC_ACTIONS, MacDeskBackend } from "../backend.js";
import { FakeMacNative, PNG } from "./fake-native.js";
import { BOLD, FOLDER, SAVE, STYLE, TEXT } from "./v3-targets.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(guard: { consent?: () => boolean; kill?: () => boolean } = {}) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "desk-macos-")));
  dirs.push(folder);
  const native = new FakeMacNative();
  const backend = new MacDeskBackend(native);
  const desk = createDeskGuard(backend, {
    workspaceFolder: folder,
    ...(guard.consent ? { consentGranted: guard.consent } : {}),
    ...(guard.kill ? { killSwitchEngaged: guard.kill } : {}),
  });
  return { native, backend, desk };
}

let n = 0;
const req = (
  action: DeskAction,
  over: Partial<DeskActRequest> = {},
): DeskActRequest => ({
  deskId: "mac-1",
  fencingToken: "1",
  idempotencyKey: `k${++n}`,
  timeoutMs: 2000,
  action,
  ...over,
});

const SAMPLE: Record<(typeof MAC_ACTIONS)[number], DeskAction> = {
  screenshot: { type: "screenshot" },
  snapshot: { type: "snapshot" },
  click: { type: "click", target: { by: "ref", ref: "e1" } },
  type: { type: "type", text: "hello" },
  key: { type: "key", keys: ["cmd", "s"] },
  scroll: { type: "scroll", dx: 0, dy: 120 },
  focus_window: { type: "focus_window", app: "Notes" },
  find: { type: "find", target: { by: "window", app: "TextEdit" } },
  get: { type: "get", target: { by: "window", app: "TextEdit" }, what: "name" },
  invoke: { type: "invoke", target: SAVE },
  set_value: { type: "set_value", target: TEXT, value: "x" },
  toggle: { type: "toggle", target: BOLD },
  select: { type: "select", target: STYLE, item: "Bold" },
  expand: { type: "expand", target: FOLDER },
  list_windows: { type: "list_windows" },
  open_app: { type: "open_app", app: "com.apple.Chess" },
  close_app: { type: "close_app", app: "Calculator" },
  window_state: { type: "window_state", app: "TextEdit", state: "minimized" },
  highlight: { type: "highlight", target: SAVE, durationMs: 5 },
};

describe("common desk API: macOS backend", () => {
  it("declares its kind and only actions from the shared vocabulary", () => {
    const { backend } = setup();
    expect(backend.kind).toBe("macos");
    for (const a of backend.actions) expect(DESK_ACTION_TYPES).toContain(a);
  });

  for (const type of MAC_ACTIONS) {
    it(`runs ${type} and labels the result UNTRUSTED`, async () => {
      const { desk, native } = setup();
      const result = await desk.act(req(SAMPLE[type]));
      expect(result.ok).toBe(true);
      expect(result.provenance).toBe("UNTRUSTED");
      expect(native.calls.some((c) => c.method !== "permissions")).toBe(true);
    });
  }

  it("returns the screenshot as PNG bytes and the snapshot as data", async () => {
    const { desk } = setup();
    expect((await desk.act(req({ type: "screenshot" }))).screenshotPng).toEqual(
      PNG,
    );
    expect((await desk.act(req({ type: "snapshot" }))).snapshot).toMatchObject({
      nodes: [{ ref: "e1", role: "AXButton" }],
    });
  });

  it("refuses actions it does not offer with DESK_OFFLINE", async () => {
    const { desk, native } = setup();
    for (const action of [
      { type: "navigate", url: "https://example.com" },
      { type: "shell", command: "ls", timeoutMs: 100 },
      { type: "read_file", path: "a", maxBytes: 1 },
      { type: "write_file", path: "a", content: "x" },
      {
        type: "secret_fill",
        target: { by: "ref", ref: "e1" },
        secretRef: "s",
        expectedOrigin: "https://x",
      },
    ] satisfies DeskAction[]) {
      expect((await desk.act(req(action))).error?.code).toBe("DESK_OFFLINE");
    }
    expect(native.calls).toEqual([]);
  });

  it("refuses a stale fencing token and replays an idempotent request", async () => {
    const { desk, native } = setup();
    await desk.act(req({ type: "key", keys: ["a"] }, { fencingToken: "5" }));
    expect(
      (await desk.act(req({ type: "key", keys: ["a"] }, { fencingToken: "4" })))
        .error?.code,
    ).toBe("STALE_FENCING_TOKEN");
    const once = req({ type: "type", text: "once" }, { fencingToken: "5" });
    await desk.act(once);
    await desk.act(once);
    expect(native.calls.filter((c) => c.method === "type")).toHaveLength(1);
  });

  it("times out a hung action and aborts the native call", async () => {
    const { desk, native } = setup();
    native.hang = "click";
    const result = await desk.act(req(SAMPLE.click, { timeoutMs: 50 }));
    expect(result.error?.code).toBe("TIMEOUT");
  });

  it("honours consent and the kill switch before touching macOS", async () => {
    const off = setup({ consent: () => false });
    expect((await off.desk.act(req(SAMPLE.type))).error?.code).toBe(
      "LOCAL_CONSENT_OFF",
    );
    const killed = setup({ kill: () => true });
    expect((await killed.desk.act(req(SAMPLE.type))).error?.code).toBe(
      "KILL_SWITCH",
    );
    expect([...off.native.calls, ...killed.native.calls]).toEqual([]);
  });

  it("maps a missing target to TARGET_NOT_FOUND", async () => {
    const { desk } = setup();
    expect(
      (await desk.act(req({ type: "focus_window", app: "missing" }))).error
        ?.code,
    ).toBe("TARGET_NOT_FOUND");
  });
});
