import { describe, expect, it } from "bun:test";

import type { DeskAction } from "@vibecontrols/plugin-sdk/desk";

import {
  MacDeskBackend,
  permissionMessage,
  REQUIRED_PERMISSIONS,
} from "../backend.js";
import { MacNativeError } from "../native.js";
import { FakeMacNative } from "./fake-native.js";

const ctx = () => ({
  deskId: "mac-1",
  signal: new AbortController().signal,
  paths: {},
});

const act = (b: MacDeskBackend, action: DeskAction) => b.act(action, ctx());

describe("macOS permissions", () => {
  it("prompts once for a missing permission and runs when the person grants it", async () => {
    const native = new FakeMacNative({
      permissions: { screenRecording: false },
      grantOnPrompt: ["screenRecording"],
    });
    const b = new MacDeskBackend(native);
    expect(await act(b, { type: "screenshot" })).toMatchObject({ ok: true });
    expect(native.prompts).toEqual([["screenRecording"]]);
  });

  it("fails clearly when the permission stays off, and does not prompt again", async () => {
    let clock = 0;
    const native = new FakeMacNative({ permissions: { accessibility: false } });
    const b = new MacDeskBackend(native, {
      now: () => clock,
      appLabel: "Terminal",
    });
    const first = await act(b, { type: "type", text: "x" });
    expect(first).toMatchObject({ ok: false, error: { code: "DESK_OFFLINE" } });
    expect(first.error?.message).toBe(
      permissionMessage("accessibility", "Terminal"),
    );
    expect(first.error?.message).toContain(
      "System Settings > Privacy & Security > Accessibility",
    );
    clock += 10_000;
    await act(b, { type: "click", target: { by: "point", x: 1, y: 1 } });
    expect(native.prompts).toEqual([["accessibility"]]);
    expect(
      native.calls.some((c) => c.method === "type" || c.method === "click"),
    ).toBe(false);
  });

  it("prompts again only after the re-prompt interval", async () => {
    let clock = 0;
    const native = new FakeMacNative({ permissions: { accessibility: false } });
    const b = new MacDeskBackend(native, {
      now: () => clock,
      permissionTtlMs: 0,
      repromptAfterMs: 60_000,
    });
    await act(b, { type: "key", keys: ["a"] });
    clock += 59_999;
    await act(b, { type: "key", keys: ["a"] });
    expect(native.prompts).toEqual([["accessibility"]]);
    // For example after the person removed a stale entry in System Settings.
    clock += 1;
    await act(b, { type: "key", keys: ["a"] });
    expect(native.prompts).toEqual([["accessibility"], ["accessibility"]]);
    // The second time macOS shows no alert of its own: open the pane.
    expect(native.openedSettings).toEqual([false, true]);
  });

  it("explains a stale grant left by an updated helper", () => {
    expect(permissionMessage("accessibility", "X")).toContain(
      "select X, remove it with the minus button, then try again and allow it",
    );
  });

  it("names Screen Recording for screenshots", () => {
    expect(permissionMessage("screenRecording", "X")).toContain(
      "Screen & System Audio Recording",
    );
    expect(permissionMessage("screenRecording", "X")).toContain(
      "choose Quit & Reopen",
    );
    expect(permissionMessage("accessibility", "X")).not.toContain("Reopen");
    expect(REQUIRED_PERMISSIONS.screenshot).toEqual(["screenRecording"]);
    expect(REQUIRED_PERMISSIONS.click).toEqual(["accessibility"]);
  });

  it("caches the permission state for a few seconds", async () => {
    let clock = 0;
    const native = new FakeMacNative();
    const b = new MacDeskBackend(native, {
      now: () => clock,
      permissionTtlMs: 1000,
    });
    await act(b, { type: "key", keys: ["a"] });
    await act(b, { type: "key", keys: ["b"] });
    expect(native.calls.filter((c) => c.method === "permissions")).toHaveLength(
      1,
    );
    clock += 1500;
    await act(b, { type: "key", keys: ["c"] });
    expect(native.calls.filter((c) => c.method === "permissions")).toHaveLength(
      2,
    );
  });

  it("forgets the cache when macOS says a permission was revoked", async () => {
    const native = new FakeMacNative();
    const b = new MacDeskBackend(native);
    native.failNext = {
      method: "click",
      error: new MacNativeError("PERMISSION_DENIED", "denied", "accessibility"),
    };
    const r = await act(b, { type: "click", target: { by: "ref", ref: "e1" } });
    expect(r.error?.message).toContain("Accessibility");
    native.failNext = {
      method: "key",
      error: new MacNativeError("PERMISSION_DENIED", "plain"),
    };
    expect((await act(b, { type: "key", keys: ["a"] })).error?.message).toBe(
      "plain",
    );
    expect(
      native.calls.filter((c) => c.method === "permissions").length,
    ).toBeGreaterThanOrEqual(2);
  });
});

describe("macOS actions", () => {
  it("passes targets, buttons and counts to macOS", async () => {
    const native = new FakeMacNative();
    const b = new MacDeskBackend(native);
    await act(b, {
      type: "click",
      target: { by: "point", x: 3, y: 4 },
      button: "right",
      count: 2,
    });
    await act(b, { type: "click", target: { by: "ref", ref: "e1" } });
    await act(b, {
      type: "type",
      text: "hi",
      target: { by: "ref", ref: "e2" },
    });
    await act(b, { type: "scroll", dx: 1, dy: -2 });
    const focus = await act(b, {
      type: "focus_window",
      app: "Notes",
      title: "Todo",
    });
    expect(focus.text).toBe("Notes");
    expect(native.calls.filter((c) => c.method !== "permissions")).toEqual([
      { method: "click", args: [{ by: "point", x: 3, y: 4 }, "right", 2] },
      { method: "click", args: [{ by: "ref", ref: "e1" }, "left", 1] },
      { method: "type", args: ["hi", { by: "ref", ref: "e2" }] },
      { method: "scroll", args: [undefined, 1, -2] },
      { method: "focusWindow", args: ["Notes", "Todo"] },
    ]);
  });

  it("maps native failures to desk error codes", async () => {
    const native = new FakeMacNative();
    const b = new MacDeskBackend(native);
    native.failNext = {
      method: "key",
      error: new MacNativeError("CANCELLED", "x"),
    };
    expect((await act(b, { type: "key", keys: ["a"] })).error?.code).toBe(
      "TIMEOUT",
    );
    native.failNext = {
      method: "key",
      error: new MacNativeError("HELPER_FAILED", "boom"),
    };
    expect((await act(b, { type: "key", keys: ["a"] })).error).toEqual({
      code: "DESK_OFFLINE",
      message: "boom",
    });
    native.failNext = { method: "key", error: new Error("plain") };
    expect((await act(b, { type: "key", keys: ["a"] })).error?.message).toBe(
      "plain",
    );
    // A fresh backend, so the permission check reaches macOS; the helper
    // bridge only ever throws Errors, but the backend must survive anything.
    const fresh = new FakeMacNative();
    fresh.failNext = {
      method: "permissions",
      error: "weird" as unknown as Error,
    };
    expect(
      (await act(new MacDeskBackend(fresh), { type: "key", keys: ["a"] })).error
        ?.code,
    ).toBe("DESK_OFFLINE");
  });

  it("refuses an action outside its list", async () => {
    const b = new MacDeskBackend(new FakeMacNative());
    expect(
      (await act(b, { type: "navigate", url: "https://x" })).error?.code,
    ).toBe("DESK_OFFLINE");
  });

  it("reports a snapshot without an app in front", async () => {
    const b = new MacDeskBackend(new FakeMacNative({ front: null }));
    const r = await act(b, { type: "snapshot" });
    expect(r.ok).toBe(true);
    expect(r.text).toBeUndefined();
  });
});

describe("own-machine safety hooks (BOFF-16567)", () => {
  it("reports the app in front for the app allow list", async () => {
    const b = new MacDeskBackend(new FakeMacNative());
    expect(await b.activeApp(new AbortController().signal)).toEqual({
      name: "Safari",
      bundleId: "com.apple.Safari",
    });
    const none = new MacDeskBackend(new FakeMacNative({ front: null }));
    expect(await none.activeApp(new AbortController().signal)).toBeNull();
    const noName = new MacDeskBackend(
      new FakeMacNative({ front: { name: "Finder" } }),
    );
    expect(await noName.activeApp(new AbortController().signal)).toEqual({
      name: "Finder",
    });
  });

  it("refuses to report the app in front without Accessibility", async () => {
    const b = new MacDeskBackend(
      new FakeMacNative({ permissions: { accessibility: false } }),
    );
    await expect(b.activeApp(new AbortController().signal)).rejects.toThrow(
      "Accessibility",
    );
  });

  it("shows and hides the Steward indicator, and never throws", async () => {
    const native = new FakeMacNative();
    const warnings: string[] = [];
    const b = new MacDeskBackend(native, {
      onWarn: (m) => void warnings.push(m),
    });
    b.showIndicator({ stewardName: "Ada", since: "t" });
    await Bun.sleep(1);
    expect(native.indicator).toEqual({ stewardName: "Ada", since: "t" });
    b.showIndicator(null);
    await Bun.sleep(1);
    expect(native.indicator).toBeNull();
    native.failNext = { method: "indicator", error: new Error("no menu bar") };
    b.showIndicator({ stewardName: "Ada", since: "t" });
    await Bun.sleep(1);
    expect(warnings[0]).toContain("no menu bar");
    await b.close();
    expect(native.closed).toBe(true);
  });

  it("shows and hides the live-view indicator, composes with control, sanitizes viewers, and never throws", async () => {
    const native = new FakeMacNative();
    const warnings: string[] = [];
    const b = new MacDeskBackend(native, {
      onWarn: (m) => void warnings.push(m),
    });
    // Idle -> viewing (deduplicates and drops unknown viewer strings).
    b.showViewing({
      since: "2026-12-07T19:00:00Z",
      viewers: [
        "person",
        "steward",
        "person",
        "secret@corp",
      ] as unknown as Array<"workflow" | "steward" | "person">,
    });
    await Bun.sleep(1);
    expect(native.viewing).toEqual({
      since: "2026-12-07T19:00:00Z",
      viewers: ["person", "steward"],
    });
    // Concurrent control (workflow) + viewing: both remain independently set.
    b.showIndicator({
      stewardName: "FluidGrids workflow Invoices",
      since: "2026-12-07T19:01:00Z",
      holderKind: "workflow",
    });
    await Bun.sleep(1);
    expect(native.indicator).toEqual({
      stewardName: "FluidGrids workflow Invoices",
      since: "2026-12-07T19:01:00Z",
      holderKind: "workflow",
    });
    expect(native.viewing).toEqual({
      since: "2026-12-07T19:00:00Z",
      viewers: ["person", "steward"],
    });
    // Clearing viewing leaves control intact.
    b.showViewing(null);
    await Bun.sleep(1);
    expect(native.viewing).toBeNull();
    expect(native.indicator).not.toBeNull();
    // Clearing control returns to idle.
    b.showIndicator(null);
    await Bun.sleep(1);
    expect(native.indicator).toBeNull();
    // Errors are warned and never thrown.
    native.failNext = { method: "viewing", error: new Error("no menu bar") };
    b.showViewing({ since: "t", viewers: ["person"] });
    await Bun.sleep(1);
    expect(warnings[0]).toContain("no menu bar");
    await b.close();
  });
});
