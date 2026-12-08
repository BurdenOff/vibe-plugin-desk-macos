/**
 * The desk meta's app scope on the macOS desk (BOFF-18648), over the fake
 * helper: the backend declares `enforcesAppScope`, sends `context.appScope`
 * with every screen request (version 2 and desk contract v3), refuses a
 * malformed scope, refuses macOS system shortcuts under a scope, and passes
 * the helper's LOCAL_CONSENT_OFF refusal through for the meta to audit. The
 * bridge test checks that the scope reaches the helper's wire; the Swift
 * helper holds it (`Scope.swift`).
 */
import { describe, expect, test } from "bun:test";

import type {
  DeskAction,
  DeskBackendResult,
  DeskTarget,
} from "@vibecontrols/plugin-sdk/desk";

import { MacDeskBackend } from "../backend.js";
import { createHelperBridge, type HelperProcess } from "../helper-bridge.js";
import { macSystemShortcut, printableCombo, readAppScope } from "../scope.js";
import { FakeMacNative } from "./fake-native.js";
import { SAVE } from "./v3-targets.js";

/** The backend with the desk meta's app scope in the context. */
function scoped(desk: MacDeskBackend, action: DeskAction, appScope?: unknown) {
  // The SDK context does not declare `appScope`; the desk meta adds it.
  const context = {
    deskId: "mac",
    signal: new AbortController().signal,
    paths: {},
    ...(appScope === undefined ? {} : { appScope }),
  };
  return desk.act(action, context);
}

const POINT: DeskTarget = { by: "point", x: 10, y: 10 };

const SCREEN_ACTIONS: DeskAction[] = [
  { type: "screenshot" },
  { type: "snapshot" },
  { type: "click", target: POINT },
  { type: "type", text: "hi" },
  { type: "key", keys: ["cmd", "a"] },
  { type: "scroll", dx: 0, dy: 100 },
  { type: "focus_window", app: "Safari" },
  { type: "snapshot", depth: 2 },
  { type: "find", target: SAVE },
  { type: "get", target: SAVE, what: "name" },
  { type: "invoke", target: SAVE },
  { type: "set_value", target: SAVE, value: "x" },
  { type: "toggle", target: SAVE },
  { type: "select", target: SAVE, item: "a" },
  { type: "expand", target: SAVE },
  { type: "list_windows" },
  { type: "open_app", app: "Safari" },
  { type: "close_app", app: "Safari" },
  { type: "window_state", app: "Safari", state: "normal" },
  { type: "highlight", target: SAVE },
];

const REFUSED: DeskBackendResult = {
  ok: false,
  error: {
    code: "LOCAL_CONSENT_OFF",
    message: "app 'Safari' is not on the allow list",
  },
};

describe("app scope on the macOS desk (BOFF-18648)", () => {
  test("the backend declares that it holds the meta's app scope", () => {
    expect(new MacDeskBackend(new FakeMacNative()).enforcesAppScope).toBe(true);
  });

  test("readAppScope reads, normalises and bounds the scope", () => {
    expect(readAppScope({})).toBeUndefined();
    // The desk meta keeps names of up to 256 characters.
    expect(readAppScope({ appScope: { apps: ["x".repeat(256)] } })).toEqual([
      "x".repeat(256),
    ]);
    expect(
      readAppScope({ appScope: { apps: [" Safari ", "", "com.apple.Notes"] } }),
    ).toEqual(["safari", "com.apple.notes"]);
    for (const appScope of [
      null,
      "safari",
      {},
      { apps: "safari" },
      { apps: [1] },
      { apps: ["x".repeat(257)] },
      { apps: Array.from({ length: 65 }, (_, i) => `a${i}`) },
    ]) {
      expect(readAppScope({ appScope })).toBeNull();
    }
  });

  test("every screen action carries the scope to the helper, which refuses an app outside it", async () => {
    const native = new FakeMacNative();
    const desk = new MacDeskBackend(native);
    for (const action of SCREEN_ACTIONS) {
      expect({
        action: action.type,
        result: await scoped(desk, action, { apps: ["notes"] }),
      }).toEqual({ action: action.type, result: REFUSED });
    }
    const carried = native.scopes.filter(
      (s) => s.method !== "permissions" && s.method !== "requestPermissions",
    );
    expect(carried.length).toBe(SCREEN_ACTIONS.length);
    expect(carried.every((s) => s.appScope?.[0] === "notes")).toBe(true);
  });

  test("an approved app's actions run as before", async () => {
    const desk = new MacDeskBackend(new FakeMacNative());
    for (const apps of [["safari"], ["com.apple.safari"]]) {
      expect(
        await scoped(desk, { type: "click", target: POINT }, { apps }),
      ).toEqual({ ok: true });
      expect((await scoped(desk, { type: "screenshot" }, { apps })).ok).toBe(
        true,
      );
      expect(
        await scoped(desk, { type: "key", keys: ["cmd", "a"] }, { apps }),
      ).toEqual({ ok: true });
    }
  });

  test("a scoped screenshot requires Accessibility for full-window masking and discards unmasked frames (BOFF-18783)", async () => {
    const noAx = new FakeMacNative({
      permissions: { screenRecording: true, accessibility: false },
    });
    const desk = new MacDeskBackend(noAx);
    const refused = await scoped(
      desk,
      { type: "screenshot" },
      {
        apps: ["safari"],
      },
    );
    expect(refused.ok).toBe(false);
    expect(refused.error?.code).toBe("DESK_OFFLINE");
    expect(refused.error?.message).toContain("Accessibility");
    expect(refused.screenshotPng).toBeUndefined();
    expect(noAx.calls.some((c) => c.method === "screenshot")).toBe(false);
  });

  test("without a scope nothing changes, and no scope is sent", async () => {
    const native = new FakeMacNative();
    const desk = new MacDeskBackend(native);
    expect(await scoped(desk, { type: "key", keys: ["cmd", "space"] })).toEqual(
      { ok: true },
    );
    expect(native.scopes.every((s) => s.appScope === undefined)).toBe(true);
  });

  test("a malformed scope is refused before the helper is asked", async () => {
    const native = new FakeMacNative();
    const desk = new MacDeskBackend(native);
    for (const appScope of [null, { apps: "safari" }, { apps: [3] }]) {
      expect(
        await scoped(desk, { type: "click", target: POINT }, appScope),
      ).toEqual({
        ok: false,
        error: {
          code: "LOCAL_CONSENT_OFF",
          message:
            "the app scope is malformed, so the app allow list cannot be held",
        },
      });
    }
    expect(native.calls).toEqual([]);
  });

  test("macOS system shortcuts are refused under a scope before the helper is asked", async () => {
    const native = new FakeMacNative();
    const desk = new MacDeskBackend(native);
    for (const keys of [
      ["cmd", "space"],
      ["ctrl", "space"],
      ["cmd", "tab"],
      ["cmd", "option", "escape"],
      ["cmd", "shift", "4"],
      ["cmd", "ctrl", "q"],
      ["cmd", "shift", "q"],
      ["cmd", "alt", "d"],
      ["ctrl", "up"],
      ["ctrl", "f2"],
      ["f3"],
      ["f11"],
      ["cmd", "f5"],
      ["cmd+space"],
    ]) {
      const result = await scoped(
        desk,
        { type: "key", keys },
        {
          apps: ["safari"],
        },
      );
      expect(result).toEqual({
        ok: false,
        error: {
          code: "LOCAL_CONSENT_OFF",
          message: `key combination '${keys.join(" ")}' is a macOS system shortcut that the system handles, not the app in front`,
        },
      });
    }
    expect(native.calls).toEqual([]);
  });

  test("app-local combinations still run under a scope", async () => {
    const desk = new MacDeskBackend(new FakeMacNative());
    for (const keys of [
      ["cmd", "c"],
      ["cmd", "s"],
      ["cmd", "`"],
      ["ctrl", "option", "a"],
      ["shift", "f3"],
      ["ctrl", "f9"],
      ["enter"],
    ]) {
      expect(
        await scoped(desk, { type: "key", keys }, { apps: ["safari"] }),
      ).toEqual({ ok: true });
    }
  });

  test("the helper's scope refusal keeps its detail for v3 callers", async () => {
    const native = new FakeMacNative();
    const desk = new MacDeskBackend(native);
    native.failNext = {
      method: "find",
      error: new (await import("../native.js")).MacNativeError(
        "LOCAL_CONSENT_OFF",
        "Notes lives outside the system application folders",
        undefined,
        { reason: "user_writable_program", other: 1 },
      ),
    };
    expect(
      await scoped(desk, { type: "find", target: SAVE }, { apps: ["safari"] }),
    ).toEqual({
      ok: false,
      error: {
        code: "LOCAL_CONSENT_OFF",
        message: "Notes lives outside the system application folders",
        detail: { reason: "user_writable_program" },
      },
    });
  });
});

describe("macSystemShortcut", () => {
  test("names launcher and screenshot keys, and leaves the rest", () => {
    expect(macSystemShortcut(["volumeup"])).toBe("a launcher or system key");
    expect(macSystemShortcut(["printscreen"])).toBe("the screenshot key");
    expect(macSystemShortcut(["space"])).toBeNull();
    expect(macSystemShortcut([])).toBeNull();
  });

  test("printableCombo hides control and formatting characters", () => {
    expect(printableCombo("cmd ‮\u0007x")).toBe("cmd ??x");
    expect(printableCombo("x".repeat(100)).length).toBe(64);
  });
});

describe("the bridge sends the scope with the request", () => {
  test("appScope travels in params, and only when given", async () => {
    const written: Array<{ method: string; params: Record<string, unknown> }> =
      [];
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let exit!: () => void;
    const proc: HelperProcess = {
      write(line) {
        const req = JSON.parse(line) as {
          id: number;
          method: string;
          params: Record<string, unknown>;
        };
        written.push(req);
        queue.push(
          JSON.stringify(
            req.method === "click"
              ? { id: req.id, ok: true, result: null }
              : {
                  id: req.id,
                  ok: false,
                  error: {
                    code: "LOCAL_CONSENT_OFF",
                    message: "app 'Notes' is not on the allow list",
                  },
                },
          ),
        );
        wake?.();
      },
      lines: (async function* () {
        for (;;) {
          if (!queue.length) await new Promise<void>((r) => (wake = r));
          wake = null;
          while (queue.length) yield queue.shift()!;
        }
      })(),
      kill() {
        exit();
      },
      exited: new Promise<void>((resolve) => {
        exit = resolve;
      }),
    };
    const bridge = createHelperBridge(() => proc);
    await bridge.click(POINT, "left", 1, { appScope: ["notes"] });
    await bridge.click(POINT, "left", 1);
    const refused = await bridge
      .v3("find", { target: POINT }, { appScope: [] })
      .catch((err: unknown) => err);
    expect(written[0]?.params["appScope"]).toEqual({ apps: ["notes"] });
    expect("appScope" in (written[1]?.params ?? {})).toBe(false);
    expect(written[2]?.params["appScope"]).toEqual({ apps: [] });
    expect(refused).toMatchObject({
      code: "LOCAL_CONSENT_OFF",
      message: "app 'Notes' is not on the allow list",
    });
    await bridge.close();
  });

  test("scoped screenshot requires verified full-window masking from the helper (BOFF-18783)", async () => {
    const queue: string[] = [];
    let wake: (() => void) | null = null;
    let exit!: () => void;
    let mode: "masked" | "unverified" = "unverified";
    const proc: HelperProcess = {
      write(line) {
        const req = JSON.parse(line) as { id: number };
        const pngBase64 = Buffer.from([137, 80, 78, 71]).toString("base64");
        queue.push(
          JSON.stringify({
            id: req.id,
            ok: true,
            result:
              mode === "masked"
                ? { pngBase64, masked: 1, fullWindowMasking: true }
                : { pngBase64 },
          }),
        );
        wake?.();
      },
      lines: (async function* () {
        for (;;) {
          if (!queue.length) await new Promise<void>((r) => (wake = r));
          wake = null;
          while (queue.length) yield queue.shift()!;
        }
      })(),
      kill() {
        exit();
      },
      exited: new Promise<void>((resolve) => {
        exit = resolve;
      }),
    };
    const bridge = createHelperBridge(() => proc);
    await expect(
      bridge.screenshot({ appScope: ["safari"] }),
    ).rejects.toMatchObject({
      code: "HELPER_FAILED",
      message:
        "scoped screenshot lacks verified full-window sensitive-field masking",
    });
    // Unscoped screenshots still work without fullWindowMasking.
    expect(await bridge.screenshot()).toEqual(
      new Uint8Array([137, 80, 78, 71]),
    );
    mode = "masked";
    expect(await bridge.screenshot({ appScope: ["safari"] })).toEqual(
      new Uint8Array([137, 80, 78, 71]),
    );
    await bridge.close();
  });
});
