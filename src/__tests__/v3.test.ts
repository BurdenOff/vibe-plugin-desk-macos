/**
 * Desk contract v3 on the macOS backend (P2-05m), over the fake helper and
 * behind the SDK desk guard: capabilities and routing, every v3 action and
 * its result shape, one match or nothing, the session and the lock, the
 * version 2 view of v3 codes, the result readers and the shared contract
 * suite.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDeskGuard,
  DESK_ACTION_TYPES,
  DESK_CONTRACT_VERSION,
  type DeskAction,
  type DeskActResult,
} from "@vibecontrols/plugin-sdk/desk";
import {
  guardContractSubject,
  isDeskTreeSnapshot,
  runDeskContractSuite,
} from "@vibecontrols/plugin-sdk/desk/testing";

import { MAC_ACTIONS, MAC_V2_ACTIONS, MacDeskBackend } from "../backend.js";
import { createHelperBridge, type HelperProcess } from "../helper-bridge.js";
import { MAC_V3_METHODS, MacNativeError } from "../native.js";
import {
  hasSnapshotOptions,
  MAC_SELECTOR_PLATFORMS,
  MAC_TARGET_KINDS,
  MAC_V3_ACTIONS,
  readBounds,
  readErrorDetail,
  readGetValue,
  readMatch,
  readSelector,
  readSession,
  readTree,
  readWindow,
  targetArg,
} from "../v3.js";
import { FakeMacNative } from "./fake-native.js";
import {
  BOLD,
  FOLDER,
  KEYPAD_BUTTONS,
  MISSING,
  PASSWORD,
  SAVE,
  STYLE,
  TEXT,
} from "./v3-targets.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const folder = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "desk-macos-v3-")));
  dirs.push(dir);
  return dir;
};

function setup(native = new FakeMacNative()) {
  const backend = new MacDeskBackend(native);
  const guard = createDeskGuard(backend, { workspaceFolder: folder() });
  let n = 0;
  const act = (
    action: DeskAction,
    version: 2 | 3 = DESK_CONTRACT_VERSION,
    timeoutMs = 2_000,
  ): Promise<DeskActResult> =>
    guard.act({
      deskId: "mac-1",
      fencingToken: "1",
      idempotencyKey: `v3-${++n}`,
      timeoutMs,
      action,
      ...(version === 3 ? { deskContractVersion: 3 } : {}),
    });
  return { native, backend, act };
}

const v3Calls = (native: FakeMacNative) =>
  native.calls.filter((c) =>
    (MAC_V3_METHODS as readonly string[]).includes(c.method),
  );

describe("capabilities and routing", () => {
  test("reports every action, the four target kinds and the ax platform", () => {
    const { backend } = setup();
    const caps = backend.capabilities();
    expect(caps.actions).toEqual([...MAC_ACTIONS]);
    expect(caps.targetKinds).toEqual([...MAC_TARGET_KINDS]);
    expect(caps.selectorPlatforms).toEqual([...MAC_SELECTOR_PLATFORMS]);
    expect(backend.actions).toEqual([...MAC_V2_ACTIONS, ...MAC_V3_ACTIONS]);
    for (const a of caps.actions) expect(DESK_ACTION_TYPES).toContain(a);
  });

  test("the guard refuses other selector platforms and image and text targets before the helper", async () => {
    const { act, native } = setup();
    const css = await act({
      type: "invoke",
      target: { ...SAVE, platform: "css" },
    });
    expect(css.error?.code).toBe("UNSUPPORTED_ON_DESK");
    const image = await act({
      type: "find",
      target: { by: "image", pngBase64: "iVBORw0KGgo=" },
    });
    expect(image.error?.code).toBe("UNSUPPORTED_ON_DESK");
    const textTarget = await act({
      type: "get",
      target: { by: "text", text: "Save" },
      what: "name",
    });
    expect(textTarget.error?.code).toBe("UNSUPPORTED_ON_DESK");
    expect(v3Calls(native)).toEqual([]);
  });

  test("actions the macOS desk does not offer stay refused", async () => {
    const { act } = setup();
    const r = await act({ type: "shell", command: "ls", timeoutMs: 100 });
    expect(r.error?.code).toBe("UNSUPPORTED_ON_DESK");
    const v2 = await act({ type: "shell", command: "ls", timeoutMs: 100 }, 2);
    expect(v2.error?.code).toBe("DESK_OFFLINE");
  });

  test("a missing Accessibility permission refuses v3 actions with the settings message", async () => {
    const native = new FakeMacNative({ permissions: { accessibility: false } });
    const { act } = setup(native);
    const r = await act({ type: "find", target: SAVE });
    expect(r.error?.code).toBe("DESK_OFFLINE");
    expect(r.error?.message).toContain("Accessibility");
    expect(v3Calls(native)).toEqual([]);
  });

  test("hasSnapshotOptions tells the two snapshot formats apart", () => {
    expect(hasSnapshotOptions({ type: "snapshot" })).toBe(false);
    expect(hasSnapshotOptions({ type: "snapshot", maxNodes: 3 })).toBe(true);
    expect(hasSnapshotOptions({ type: "snapshot", depth: 2 })).toBe(true);
    expect(
      hasSnapshotOptions({ type: "snapshot", attributes: ["AXRole"] }),
    ).toBe(true);
    expect(
      hasSnapshotOptions({ type: "snapshot", scope: { app: "TextEdit" } }),
    ).toBe(true);
    expect(hasSnapshotOptions({ type: "screenshot" })).toBe(false);
  });
});

describe("element actions", () => {
  test("find returns matches with a selector, refs that work, and truncation", async () => {
    const { act } = setup();
    const one = await act({ type: "find", target: SAVE });
    expect(one.ok).toBe(true);
    expect(one.truncated).toBe(false);
    const match = one.matches?.[0];
    if (!match) throw new Error("find returned no match");
    expect(match).toMatchObject({
      role: "AXButton",
      name: "Save",
      automationId: "save",
      enabled: true,
      visible: true,
      bounds: { x: 600, y: 85, w: 60, h: 20 },
    });
    expect(match.selector?.platform).toBe("ax");
    expect(match.selector?.app).toBe("com.apple.TextEdit");
    // The ref from find is a target until the next find or snapshot.
    const byRef = await act({
      type: "invoke",
      target: { by: "ref", ref: match.ref },
    });
    expect(byRef.ok).toBe(true);
    // A later find ends those refs, and never hands the same name out again.
    const again = await act({ type: "find", target: SAVE });
    expect(again.matches?.[0]?.ref).not.toBe(match.ref);
    const stale = await act({
      type: "invoke",
      target: { by: "ref", ref: match.ref },
    });
    expect(stale.error?.detail).toEqual({ matches: 0 });

    const many = await act({ type: "find", target: KEYPAD_BUTTONS, max: 2 });
    expect(many.matches?.map((m) => m.name)).toEqual(["7", "8"]);
    expect(many.truncated).toBe(true);

    const none = await act({ type: "find", target: MISSING });
    expect(none.ok).toBe(true);
    expect(none.matches).toEqual([]);
  });

  test("an action on several matches is refused with the count and up to five candidates", async () => {
    const { act, native } = setup();
    const r = await act({ type: "invoke", target: KEYPAD_BUTTONS });
    expect(r.error?.code).toBe("TARGET_NOT_FOUND");
    expect(r.error?.detail?.["matches"]).toBe(3);
    expect(r.error?.detail?.["candidates"]).toMatchObject([
      { name: "7" },
      { name: "8" },
      { name: "Add" },
    ]);
    // A version 2 caller sees the code without the detail.
    const v2 = await act({ type: "invoke", target: KEYPAD_BUTTONS }, 2);
    expect(v2.error?.code).toBe("TARGET_NOT_FOUND");
    expect(v2.error?.detail).toBeUndefined();
    expect(native.desk.outlines).toEqual([]);
  });

  test("a target that finds nothing carries detail.matches = 0", async () => {
    const { act } = setup();
    for (const action of [
      { type: "invoke", target: MISSING },
      { type: "get", target: { by: "ref", ref: "e999" }, what: "name" },
      { type: "highlight", target: { by: "window", app: "Nope" } },
    ] satisfies DeskAction[]) {
      const r = await act(action);
      expect(r.error?.code).toBe("TARGET_NOT_FOUND");
      expect(r.error?.detail).toEqual({ matches: 0 });
    }
  });

  test("get reads name, text, value, state, bounds and attributes", async () => {
    const { act } = setup();
    expect((await act({ type: "get", target: SAVE, what: "name" })).value).toBe(
      "Save",
    );
    expect((await act({ type: "get", target: TEXT, what: "text" })).value).toBe(
      "hello",
    );
    expect(
      (await act({ type: "get", target: TEXT, what: "value" })).value,
    ).toBe("hello");
    expect(
      (await act({ type: "get", target: BOLD, what: "state" })).value,
    ).toMatchObject({ checked: "false", enabled: "true" });
    expect(
      (await act({ type: "get", target: SAVE, what: "bounds" })).value,
    ).toEqual({ x: 600, y: 85, w: 60, h: 20 });
    expect(
      (
        await act({
          type: "get",
          target: SAVE,
          what: "attributes",
          attributes: ["AXRole"],
        })
      ).value,
    ).toMatchObject({ AXRole: "AXButton" });
    const window = { by: "window", app: "TextEdit" } as const;
    expect(
      (await act({ type: "get", target: window, what: "state" })).value,
    ).toBe("normal");
  });

  test("a secure field's value is never read and set_value refuses it", async () => {
    const { act } = setup();
    expect(
      (await act({ type: "get", target: PASSWORD, what: "value" })).value,
    ).toBeNull();
    const found = await act({ type: "find", target: PASSWORD });
    expect(found.matches?.[0]?.value).toBeUndefined();
    const set = await act({ type: "set_value", target: PASSWORD, value: "x" });
    expect(set.error?.code).toBe("UNSUPPORTED_ON_DESK");
  });

  test("set_value, toggle, select and expand change the element", async () => {
    const { act, native } = setup();
    expect(
      (await act({ type: "set_value", target: TEXT, value: "typed" })).ok,
    ).toBe(true);
    expect(
      (await act({ type: "get", target: TEXT, what: "value" })).value,
    ).toBe("typed");
    expect((await act({ type: "toggle", target: BOLD })).value).toBe("on");
    expect(
      (await act({ type: "toggle", target: BOLD, state: "on" })).value,
    ).toBe("on");
    expect(
      (await act({ type: "toggle", target: BOLD, state: "off" })).value,
    ).toBe("off");
    expect(
      (await act({ type: "select", target: STYLE, item: "Bold" })).ok,
    ).toBe(true);
    const missing = await act({ type: "select", target: STYLE, item: "Heavy" });
    expect(missing.error?.code).toBe("TARGET_NOT_FOUND");
    expect((await act({ type: "expand", target: FOLDER })).ok).toBe(true);
    expect(
      (await act({ type: "expand", target: FOLDER, state: "collapsed" })).ok,
    ).toBe(true);
    expect(native.calls.find((c) => c.method === "expand")?.args).toEqual([
      { target: targetArg(FOLDER), state: "expanded" },
    ]);
    const noState = await act({ type: "toggle", target: SAVE });
    expect(noState.error?.code).toBe("UNSUPPORTED_ON_DESK");
    // A version 2 caller sees UNSUPPORTED_ON_DESK as DESK_OFFLINE.
    expect((await act({ type: "toggle", target: SAVE }, 2)).error?.code).toBe(
      "DESK_OFFLINE",
    );
  });

  test("highlight outlines one element and never acts", async () => {
    const { act, native } = setup();
    const r = await act({ type: "highlight", target: SAVE });
    expect(r.ok).toBe(true);
    expect(r.matches).toHaveLength(1);
    expect(native.desk.outlines).toEqual([
      { ref: r.matches?.[0]?.ref ?? "", durationMs: 1_000 },
    ]);
    await act({ type: "highlight", target: SAVE, durationMs: 3 });
    expect(native.desk.outlines[1]?.durationMs).toBe(3);
  });
});

describe("windows and apps", () => {
  test("list_windows lists every window, or one app's", async () => {
    const { act } = setup();
    const all = await act({ type: "list_windows" });
    expect(all.windows?.map((w) => w.app)).toEqual([
      "com.apple.TextEdit",
      "com.apple.calculator",
    ]);
    expect(all.windows?.[0]).toEqual({
      app: "com.apple.TextEdit",
      title: "notes.txt",
      processName: "TextEdit",
      pid: 101,
      bounds: { x: 100, y: 80, w: 600, h: 400 },
      state: "normal",
      focused: true,
    });
    const one = await act({ type: "list_windows", app: "Calculator" });
    expect(one.windows?.map((w) => w.title)).toEqual(["Calculator"]);
  });

  test("open_app opens a registered app and refuses paths and command lines", async () => {
    const { act, native } = setup();
    const chess = await act({ type: "open_app", app: "com.apple.Chess" });
    expect(chess.windows?.[0]?.title).toBe("Game 1");
    const args = native.calls.find((c) => c.method === "openApp")?.args;
    expect(args).toEqual([{ app: "com.apple.Chess", args: [] }]);
    const path = await act({
      type: "open_app",
      app: "/System/Applications/Calculator.app",
    });
    expect(path.error?.code).toBe("TARGET_NOT_FOUND");
    const terminal = await act({ type: "open_app", app: "com.apple.Terminal" });
    expect(terminal.error?.code).toBe("UNSUPPORTED_ON_DESK");
    const late = await act({
      type: "open_app",
      app: "com.apple.Chess",
      waitForTitle: "Game 9",
    });
    expect(late.error?.code).toBe("TIMEOUT");
    await act({
      type: "open_app",
      app: "TextEdit",
      args: ["/Users/me/notes.txt"],
      waitForTitle: "notes",
    });
    expect(
      native.calls.filter((c) => c.method === "openApp").at(-1)?.args,
    ).toEqual([
      { app: "TextEdit", args: ["/Users/me/notes.txt"], waitForTitle: "notes" },
    ]);
  });

  test("close_app quits politely, closes titled windows, and never forces", async () => {
    const { act, native } = setup();
    expect((await act({ type: "close_app", app: "Nope" })).error?.code).toBe(
      "TARGET_NOT_FOUND",
    );
    native.desk.apps[1]!.quits = false;
    expect(
      (await act({ type: "close_app", app: "Calculator" })).error?.code,
    ).toBe("UNSUPPORTED_ON_DESK");
    expect(
      (await act({ type: "close_app", app: "TextEdit", title: "notes" })).ok,
    ).toBe(true);
    expect((await act({ type: "close_app", app: "TextEdit" })).ok).toBe(true);
    expect(
      native.calls.filter((c) => c.method === "closeApp")[2]?.args,
    ).toEqual([{ app: "TextEdit", title: "notes" }]);
  });

  test("window_state answers the window in its new state", async () => {
    const { act } = setup();
    for (const state of ["maximized", "minimized", "normal"] as const) {
      const r = await act({ type: "window_state", app: "TextEdit", state });
      expect(r.windows?.[0]?.state).toBe(state);
    }
    const none = await act({
      type: "window_state",
      app: "TextEdit",
      title: "nope",
      state: "normal",
    });
    expect(none.error?.code).toBe("TARGET_NOT_FOUND");
  });
});

describe("tree snapshots", () => {
  test("snapshot options answer desk-tree-v1, bounded by depth and maxNodes", async () => {
    const { act } = setup();
    const full = await act({
      type: "snapshot",
      scope: { app: "com.apple.TextEdit", title: "notes" },
    });
    expect(isDeskTreeSnapshot(full.snapshot)).toBe(true);
    const tree = readTree(full.snapshot);
    expect(tree.nodes[0]).toMatchObject({ role: "AXWindow", depth: 0 });
    expect(tree.nodes[1]?.parentRef).toBe(tree.nodes[0]?.ref);
    expect(tree.window?.title).toBe("notes.txt");
    expect(tree.truncated).toBe(false);

    const shallow = readTree(
      (await act({ type: "snapshot", scope: { app: "TextEdit" }, depth: 1 }))
        .snapshot,
    );
    expect(shallow.nodes.every((node) => node.depth <= 1)).toBe(true);
    expect(shallow.truncated).toBe(true);

    const two = readTree(
      (await act({ type: "snapshot", maxNodes: 2 })).snapshot,
    );
    expect(two.nodes).toHaveLength(2);
    expect(two.truncated).toBe(true);

    const scoped = readTree(
      (
        await act({
          type: "snapshot",
          scope: { target: TEXT },
          attributes: ["AXRole"],
        })
      ).snapshot,
    );
    expect(scoped.nodes[0]).toMatchObject({
      role: "AXTextArea",
      attributes: { AXRole: "AXTextArea" },
    });

    const missing = await act({
      type: "snapshot",
      scope: { app: "Nope" },
    });
    expect(missing.error?.code).toBe("TARGET_NOT_FOUND");
    expect(missing.error?.detail).toEqual({ matches: 0 });
  });

  test("a snapshot without options keeps the version 2 shape", async () => {
    const { act, native } = setup();
    const r = await act({ type: "snapshot" });
    expect(isDeskTreeSnapshot(r.snapshot)).toBe(false);
    expect(native.calls.some((c) => c.method === "treeSnapshot")).toBe(false);
  });
});

describe("sessions and the lock", () => {
  test("sessions() reports the Aqua session and missing permissions", async () => {
    const native = new FakeMacNative();
    const { backend } = setup(native);
    expect(await backend.sessions()).toEqual([
      {
        sessionKey: "default",
        kind: "aqua",
        user: "ec2-user",
        interactive: true,
        locked: false,
        width: 1024,
        height: 768,
        scale: 2,
        busy: null,
        missingPermissions: [],
      },
    ]);
    native.desk.permissions.screenRecording = false;
    native.desk.locked = true;
    native.desk.onConsole = false;
    const [session] = await backend.sessions(AbortSignal.timeout(1_000));
    expect(session).toMatchObject({
      locked: true,
      interactive: false,
      missingPermissions: ["screenRecording"],
    });
  });

  test("a locked screen refuses v3 actions with DESK_UNAVAILABLE; version 2 actions are unchanged", async () => {
    const { act, native } = setup();
    native.desk.locked = true;
    const r = await act({ type: "find", target: SAVE });
    expect(r.error).toEqual({
      code: "DESK_UNAVAILABLE",
      message: "this Mac's screen is locked",
      detail: { reason: "locked" },
    });
    const v2view = await act({ type: "find", target: SAVE }, 2);
    expect(v2view.error).toEqual({
      code: "DESK_OFFLINE",
      message: "this Mac's screen is locked",
    });
    // The version 2 snapshot and input go on as before.
    expect((await act({ type: "snapshot" })).ok).toBe(true);
    expect((await act({ type: "key", keys: ["a"] })).ok).toBe(true);
  });
});

describe("failures", () => {
  test("a malformed helper answer fails the action instead of reaching the caller", async () => {
    const cases: Array<
      [Parameters<FakeMacNative["desk"]["call"]>[0], unknown, DeskAction]
    > = [
      ["find", { matches: [{ ref: 1 }] }, { type: "find", target: SAVE }],
      ["find", null, { type: "find", target: SAVE }],
      ["get", { value: [1] }, { type: "get", target: SAVE, what: "bounds" }],
      ["get", null, { type: "get", target: SAVE, what: "name" }],
      ["toggle", { value: "maybe" }, { type: "toggle", target: BOLD }],
      ["listWindows", { windows: [{ app: "x" }] }, { type: "list_windows" }],
      ["listWindows", {}, { type: "list_windows" }],
      ["highlight", { matches: [] }, { type: "highlight", target: SAVE }],
      ["highlight", 3, { type: "highlight", target: SAVE }],
      ["treeSnapshot", { format: "other" }, { type: "snapshot", maxNodes: 1 }],
      [
        "treeSnapshot",
        { format: "desk-tree-v1" },
        { type: "snapshot", maxNodes: 1 },
      ],
      [
        "treeSnapshot",
        {
          format: "desk-tree-v1",
          nodes: [
            { ref: "e1", role: "AXWindow", bounds: { x: 0, y: 0, w: 1, h: 1 } },
          ],
        },
        { type: "snapshot", maxNodes: 1 },
      ],
      [
        "treeSnapshot",
        { format: "desk-tree-v1", nodes: [], window: { app: "x" } },
        { type: "snapshot", maxNodes: 1 },
      ],
    ];
    for (const [method, value, action] of cases) {
      const { act, native } = setup();
      native.desk.rawAnswer = { method, value };
      const r = await act(action);
      expect(r.error?.code).toBe("DESK_OFFLINE");
      expect(r.error?.message).toContain("malformed");
    }
  });

  test("helper failures, cancellations and timeouts map to contract codes", async () => {
    const { act, native } = setup();
    native.failNext = {
      method: "invoke",
      error: new MacNativeError("HELPER_FAILED", "AXPress failed (-25200)"),
    };
    expect((await act({ type: "invoke", target: SAVE })).error).toEqual({
      code: "DESK_OFFLINE",
      message: "AXPress failed (-25200)",
    });
    native.failNext = {
      method: "find",
      error: new MacNativeError("PERMISSION_DENIED", "off", "accessibility"),
    };
    expect(
      (await act({ type: "find", target: SAVE })).error?.message,
    ).toContain("Accessibility");
    native.hang = "openApp";
    const hung = await act({ type: "open_app", app: "com.apple.Chess" }, 3, 50);
    expect(hung.error?.code).toBe("TIMEOUT");
  });
});

describe("readers", () => {
  test("readBounds, readWindow and readMatch take only well-formed values", () => {
    expect(readBounds({ x: 1, y: 2, w: 3, h: 4 })).toEqual({
      x: 1,
      y: 2,
      w: 3,
      h: 4,
    });
    expect(readBounds({ x: 1.5, y: 2, w: 3, h: 4 })).toBeNull();
    expect(readBounds([1, 2, 3, 4])).toBeNull();
    const bounds = { x: 0, y: 0, w: 10, h: 10 };
    expect(
      readWindow({ app: "a", title: "t", bounds, state: "weird" }),
    ).toBeNull();
    expect(
      readWindow({ app: "a", title: "t", bounds, state: "normal", pid: -1 }),
    ).toEqual({
      app: "a",
      title: "t",
      bounds,
      state: "normal",
      focused: false,
    });
    expect(readMatch({ ref: "e1", role: "AXButton" })).toBeNull();
    expect(
      readMatch({ ref: "e1", role: "AXButton", bounds, enabled: false }),
    ).toEqual({
      ref: "e1",
      role: "AXButton",
      enabled: false,
      visible: false,
      bounds,
    });
  });

  test("readSelector keeps an ax selector's known fields only", () => {
    expect(
      readSelector({ platform: "uia", path: [{ role: "Button" }] }),
    ).toBeUndefined();
    expect(readSelector({ platform: "ax", path: [] })).toBeUndefined();
    expect(
      readSelector({ platform: "ax", path: [{ name: "x" }] }),
    ).toBeUndefined();
    expect(
      readSelector({
        platform: "ax",
        app: "com.apple.calculator",
        window: { title: "Calculator", extra: 1 },
        path: [
          { role: "AXGroup", index: 2, css: "#x" },
          { role: "AXButton", automationId: "Seven", name: "x".repeat(300) },
        ],
      }),
    ).toEqual({
      by: "selector",
      platform: "ax",
      app: "com.apple.calculator",
      window: { title: "Calculator" },
      path: [
        { role: "AXGroup", index: 2 },
        { role: "AXButton", automationId: "Seven" },
      ],
    });
  });

  test("readGetValue and readErrorDetail", () => {
    expect(readGetValue(null)).toBeNull();
    expect(readGetValue(true)).toBe(true);
    expect(readGetValue(4)).toBe(4);
    expect(readGetValue(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(readGetValue([1])).toBeUndefined();
    expect(readGetValue({ a: "1", b: 2 })).toEqual({ a: "1" });
    expect(readErrorDetail(undefined)).toBeUndefined();
    expect(readErrorDetail({ secret: "x" })).toBeUndefined();
    expect(
      readErrorDetail({
        matches: 7,
        reason: "locked",
        candidates: [
          ...Array.from({ length: 6 }, (_, i) => ({
            ref: `e${i}`,
            role: "AXButton",
            bounds: { x: 0, y: 0, w: 1, h: 1 },
          })),
        ],
        extra: true,
      }),
    ).toMatchObject({ matches: 7, reason: "locked" });
    const detail = readErrorDetail({ candidates: [{ bad: 1 }], matches: -1 });
    expect(detail).toBeUndefined();
  });

  test("readSession reads defaults when fields are missing", () => {
    expect(readSession({})).toEqual({
      sessionKey: "default",
      kind: "aqua",
      interactive: false,
      locked: false,
      width: 0,
      height: 0,
      scale: 1,
      busy: null,
      missingPermissions: ["accessibility", "screenRecording"],
    });
    expect(() => readSession(null)).toThrow(MacNativeError);
  });

  test("targetArg sends only the contract's fields", () => {
    expect(
      targetArg({
        by: "selector",
        platform: "ax",
        app: "TextEdit",
        window: {
          title: "a*",
          titleMatch: "wildcard",
          class: "AXStandardWindow",
          processName: "TextEdit",
        },
        path: [
          {
            role: "AXButton",
            name: "Save",
            automationId: "s",
            className: "c",
            index: 1,
            css: "#s",
          },
        ],
      }),
    ).toEqual({
      by: "selector",
      platform: "ax",
      app: "TextEdit",
      window: {
        title: "a*",
        titleMatch: "wildcard",
        class: "AXStandardWindow",
        processName: "TextEdit",
      },
      path: [
        {
          role: "AXButton",
          name: "Save",
          automationId: "s",
          className: "c",
          index: 1,
        },
      ],
    });
    expect(
      targetArg({
        by: "selector",
        platform: "ax",
        path: [{ role: "AXButton" }],
      }),
    ).toEqual({
      by: "selector",
      platform: "ax",
      path: [{ role: "AXButton" }],
    });
    expect(targetArg({ by: "point", x: 1, y: 2 })).toEqual({
      by: "point",
      x: 1,
      y: 2,
    });
    expect(targetArg({ by: "window", app: "a", title: "t" })).toEqual({
      by: "window",
      app: "a",
      title: "t",
    });
    expect(targetArg({ by: "window", app: "a" })).toEqual({
      by: "window",
      app: "a",
    });
    expect(targetArg({ by: "text", text: "x" })).toEqual({ by: "text" });
  });
});

describe("helper bridge", () => {
  test("v3 calls go to the helper and errors keep their detail", async () => {
    const written: string[] = [];
    let push: (line: string) => void = () => undefined;
    const lines: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        const queue: string[] = [];
        let wake: (() => void) | null = null;
        push = (line) => {
          queue.push(line);
          wake?.();
        };
        return {
          async next() {
            while (queue.length === 0)
              await new Promise<void>((r) => (wake = r));
            return { value: queue.shift() ?? "", done: false };
          },
        };
      },
    };
    const proc: HelperProcess = {
      write: (line) => {
        written.push(line);
        const msg: unknown = JSON.parse(line);
        if (typeof msg !== "object" || msg === null) return;
        const id = "id" in msg ? msg.id : undefined;
        const method = "method" in msg ? msg.method : undefined;
        queueMicrotask(() =>
          push(
            method === "find"
              ? JSON.stringify({
                  id,
                  ok: true,
                  result: { matches: [], truncated: false },
                })
              : JSON.stringify({
                  id,
                  ok: false,
                  error: {
                    code: "DESK_UNAVAILABLE",
                    message: "locked",
                    detail: { reason: "locked" },
                  },
                }),
          ),
        );
      },
      lines,
      kill: () => undefined,
      exited: new Promise(() => undefined),
    };
    const bridge = createHelperBridge(() => proc);
    expect(
      await bridge.v3("find", { target: { by: "ref", ref: "e1" } }),
    ).toEqual({
      matches: [],
      truncated: false,
    });
    expect(JSON.parse(written[0] ?? "{}")).toMatchObject({ method: "find" });
    const err = await bridge.v3("get", {}).catch((e: unknown) => e);
    if (!(err instanceof MacNativeError))
      throw new Error("expected a MacNativeError");
    expect(err.code).toBe("DESK_UNAVAILABLE");
    expect(err.detail).toEqual({ reason: "locked" });
  });
});

describe("shared desk contract suite", () => {
  runDeskContractSuite(
    () =>
      guardContractSubject(new MacDeskBackend(new FakeMacNative()), {
        workspaceFolder: folder(),
        targets: { one: SAVE, none: MISSING },
      }),
    (name, fn) => test(name, fn),
  );
});
