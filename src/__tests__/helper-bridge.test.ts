/** The JSON-lines client for the Swift helper, against a scripted process. */
import { describe, expect, it } from "bun:test";

import {
  createHelperBridge,
  HELPER_LIMITS,
  type HelperProcess,
} from "../helper-bridge.js";
import { MacNativeError } from "../native.js";

type Reply = (req: {
  id: number;
  method: string;
  params: Record<string, unknown>;
}) => unknown;

/** A fake helper process: answers each request line with `reply`. */
function fakeProcess(reply: Reply) {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => {
    exit = resolve;
  });
  const written: Array<{
    id: number;
    method: string;
    params: Record<string, unknown>;
  }> = [];
  const push = (line: string) => {
    queue.push(line);
    wake?.();
  };
  const proc: HelperProcess = {
    write(line) {
      const req = JSON.parse(line) as (typeof written)[number];
      written.push(req);
      const answer = reply(req);
      if (answer !== undefined)
        queueMicrotask(() =>
          push(typeof answer === "string" ? answer : JSON.stringify(answer)),
        );
    },
    lines: (async function* () {
      while (!ended || queue.length) {
        if (!queue.length) await new Promise<void>((r) => (wake = r));
        wake = null;
        while (queue.length) yield queue.shift()!;
      }
    })(),
    kill() {
      ended = true;
      wake?.();
      exit();
    },
    exited,
  };
  return { proc, written, push, crash: () => proc.kill() };
}

const ok = (id: number, result: unknown) => ({ id, ok: true, result });

describe("createHelperBridge", () => {
  it("round-trips every method and parses results", async () => {
    const f = fakeProcess(({ id, method }) => {
      switch (method) {
        case "permissions":
        case "requestPermissions":
          return ok(id, { accessibility: true, screenRecording: false });
        case "screenshot":
          return ok(id, {
            pngBase64: Buffer.from([1, 2, 3]).toString("base64"),
          });
        case "snapshot":
          return ok(id, {
            app: { name: "Notes", bundleId: "com.apple.Notes", pid: 7 },
            nodes: [
              {
                ref: "e1",
                role: "AXWindow",
                children: [
                  {
                    ref: "e2",
                    role: "AXTextField",
                    secure: true,
                    value: "hunter2",
                  },
                  {
                    ref: "e3",
                    role: "AXTextField",
                    name: "Title",
                    value: "hi",
                  },
                ],
              },
            ],
          });
        case "focusWindow":
          return ok(id, { name: "Notes" });
        case "activeApp":
          return ok(id, null);
        default:
          return ok(id, null);
      }
    });
    const b = createHelperBridge(() => f.proc);
    expect(await b.permissions()).toEqual({
      accessibility: true,
      screenRecording: false,
    });
    expect(await b.requestPermissions(["screenRecording"])).toMatchObject({
      accessibility: true,
    });
    expect(await b.screenshot()).toEqual(new Uint8Array([1, 2, 3]));
    const snap = await b.snapshot();
    expect(snap.app).toEqual({
      name: "Notes",
      bundleId: "com.apple.Notes",
      pid: 7,
    });
    // A secure field's value never leaves, whatever the helper sent.
    expect(snap.nodes[0]?.children?.[0]).toEqual({
      ref: "e2",
      role: "AXTextField",
      secure: true,
    });
    expect(snap.nodes[0]?.children?.[1]?.value).toBe("hi");
    await b.click({ by: "point", x: 1, y: 2 }, "left", 1);
    await b.type("x", undefined);
    await b.type("x", { by: "ref", ref: "e3" });
    await b.key(["cmd", "a"]);
    await b.scroll(undefined, 0, 5);
    await b.scroll({ by: "ref", ref: "e1" }, 0, 5);
    expect(await b.focusWindow("Notes", "Todo")).toEqual({ name: "Notes" });
    expect(await b.activeApp()).toBeNull();
    await b.showIndicator({ stewardName: "Ada", since: "t" });
    expect(f.written.map((w) => w.method)).toEqual([
      "permissions",
      "requestPermissions",
      "screenshot",
      "snapshot",
      "click",
      "type",
      "type",
      "key",
      "scroll",
      "scroll",
      "focusWindow",
      "activeApp",
      "indicator",
    ]);
    expect(f.written[6]?.params).toEqual({
      text: "x",
      target: { by: "ref", ref: "e3" },
    });
    expect(f.written[10]?.params).toEqual({ app: "Notes", title: "Todo" });
    await b.close();
    await b.close();
    expect(f.written.at(-1)?.method).toBe("shutdown");
    await expect(b.permissions()).rejects.toThrow("closed");
  });

  it("turns helper errors into MacNativeError, keeping known codes", async () => {
    const f = fakeProcess(({ id, method }) =>
      method === "click"
        ? {
            id,
            ok: false,
            error: {
              code: "PERMISSION_DENIED",
              message: "no AX",
              permission: "accessibility",
            },
          }
        : method === "key"
          ? { id, ok: false, error: { code: "WHATEVER", message: 3 } }
          : { id, ok: false, error: "nope" },
    );
    const b = createHelperBridge(() => f.proc);
    const denied = await b
      .click({ by: "ref", ref: "e" }, "left", 1)
      .catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(MacNativeError);
    expect(denied).toMatchObject({
      code: "PERMISSION_DENIED",
      permission: "accessibility",
    });
    await expect(b.key(["a"])).rejects.toMatchObject({
      code: "HELPER_FAILED",
      message: "HELPER_FAILED",
    });
    await expect(b.activeApp()).rejects.toMatchObject({
      code: "HELPER_FAILED",
    });
  });

  it("rejects malformed results", async () => {
    const results: Record<string, unknown> = {
      permissions: { accessibility: "yes" },
      screenshot: {},
      snapshot: { nodes: [{ role: "x" }] },
      activeApp: { bundleId: "x" },
      focusWindow: null,
    };
    const f = fakeProcess(({ id, method }) => ok(id, results[method]));
    const b = createHelperBridge(() => f.proc);
    await expect(b.permissions()).rejects.toThrow("malformed permissions");
    await expect(b.screenshot()).rejects.toThrow("no screenshot");
    await expect(b.snapshot()).rejects.toThrow("malformed snapshot");
    await expect(b.activeApp()).rejects.toThrow("malformed app");
    await expect(b.focusWindow("X", undefined)).rejects.toMatchObject({
      code: "TARGET_NOT_FOUND",
    });
    results["snapshot"] = { app: null };
    await expect(b.snapshot()).rejects.toThrow("malformed snapshot");
  });

  it("ignores stray output and answers for unknown ids", async () => {
    const f = fakeProcess(({ id }) => {
      queueMicrotask(() => {
        f.push("helper log line");
        f.push(JSON.stringify({ id: 999, ok: true }));
        f.push(JSON.stringify([1]));
        f.push(JSON.stringify({ event: "kill", source: "hotkey" }));
        f.push(JSON.stringify({ event: "kill", source: "other" }));
        f.push(JSON.stringify({ event: "unknown" }));
      });
      return ok(id, { accessibility: true, screenRecording: true });
    });
    const events: unknown[] = [];
    const b = createHelperBridge(() => f.proc, {
      onEvent: (e) => void events.push(e),
    });
    expect((await b.permissions()).accessibility).toBe(true);
    await Bun.sleep(5);
    // The person's stop control reaches the plugin; nothing else does.
    expect(events).toEqual([
      { event: "kill", source: "hotkey" },
      { event: "kill", source: "menu" },
    ]);
  });

  it("answers a cancelled call at once and tells the helper to stop", async () => {
    const f = fakeProcess(() => undefined);
    const b = createHelperBridge(() => f.proc);
    const controller = new AbortController();
    const pending = b.click({ by: "ref", ref: "e" }, "left", 1, {
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(f.written.at(-1)).toMatchObject({
      method: "cancel",
      params: { target: 1 },
    });
    await expect(
      b.key(["a"], { signal: controller.signal }),
    ).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("fails pending calls when the helper exits, restarts it, and gives up after repeated crashes", async () => {
    let clock = 0;
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    const b = createHelperBridge(
      () => {
        const f = fakeProcess(() => undefined);
        procs.push(f);
        return f.proc;
      },
      { now: () => clock },
    );
    for (let i = 0; i < HELPER_LIMITS.maxCrashes; i++) {
      const pending = b.permissions();
      procs.at(-1)!.crash();
      await expect(pending).rejects.toThrow("exited");
      await Bun.sleep(1);
      clock += 100;
    }
    expect(procs).toHaveLength(HELPER_LIMITS.maxCrashes);
    await expect(b.permissions()).rejects.toThrow("keeps crashing");
  });

  it("gives up after starts in a row that never connected, however slow", async () => {
    let clock = 0;
    let connects = false;
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    const b = createHelperBridge(
      () => {
        const f = fakeProcess(() => undefined);
        procs.push(f);
        // A transport that can tell whether the helper connected.
        f.proc.connected = connects ? Promise.resolve() : new Promise(() => {});
        return f.proc;
      },
      { now: () => clock },
    );
    // A connected helper that exits resets the count of failed starts.
    connects = true;
    const first = b.permissions();
    await Bun.sleep(1);
    procs.at(-1)!.crash();
    await expect(first).rejects.toThrow("exited");
    connects = false;
    for (let i = 0; i < HELPER_LIMITS.maxCrashes; i++) {
      const pending = b.permissions();
      procs.at(-1)!.crash();
      await expect(pending).rejects.toThrow("exited");
      await Bun.sleep(1);
      // Far apart: the crash window alone would never give up.
      clock += HELPER_LIMITS.crashWindowMs * 2;
    }
    await expect(b.permissions()).rejects.toThrow(
      "keeps crashing (last: the macOS desk helper exited)",
    );
    expect(procs).toHaveLength(HELPER_LIMITS.maxCrashes + 1);
  });

  it("passes openSettings with a permission request", async () => {
    // Granted, so the repeat request needs no fresh helper.
    const f = fakeProcess(({ id }) =>
      ok(id, { accessibility: true, screenRecording: true }),
    );
    const b = createHelperBridge(() => f.proc);
    await b.requestPermissions(["accessibility"]);
    await b.requestPermissions(["screenRecording"], { openSettings: true });
    expect(f.written.map((w) => w.params)).toEqual([
      { permissions: ["accessibility"], openSettings: false },
      { permissions: ["screenRecording"], openSettings: true },
    ]);
    await b.close();
  });

  it("asks a fresh helper when a repeat request still finds a permission off", async () => {
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    let granted = false;
    const b = createHelperBridge(() => {
      const f = fakeProcess(({ id }) =>
        ok(id, { accessibility: granted, screenRecording: false }),
      );
      procs.push(f);
      return f.proc;
    });
    // A first request never restarts the helper.
    await b.requestPermissions(["accessibility"]);
    expect(procs).toHaveLength(1);
    // A repeat request that leaves the permission off: a new helper asks again
    // (without opening System Settings twice), and the old one exits quietly.
    const state = await b.requestPermissions(["accessibility"], {
      openSettings: true,
    });
    expect(state.accessibility).toBe(false);
    expect(procs).toHaveLength(2);
    expect(procs[0]!.written.at(-1)?.params).toEqual({
      permissions: ["accessibility"],
      openSettings: true,
    });
    expect(procs[1]!.written.map((w) => w.params)).toEqual([
      { permissions: ["accessibility"], openSettings: false },
    ]);
    // The retired helper's exit is no crash and fails nothing.
    await Bun.sleep(1);
    expect(await b.permissions()).toBeDefined();
    expect(procs).toHaveLength(2);
    // Another call in flight: no restart, so that call cannot hang.
    procs[1]!.proc.write = (line) => {
      const req = JSON.parse(line) as { id: number; method: string };
      procs[1]!.written.push({ ...req, params: {} });
      if (req.method === "requestPermissions")
        queueMicrotask(() =>
          procs[1]!.push(
            JSON.stringify(
              ok(req.id, { accessibility: false, screenRecording: false }),
            ),
          ),
        );
    };
    const slow = b.snapshot();
    await b.requestPermissions(["accessibility"], { openSettings: true });
    expect(procs).toHaveLength(2);
    procs[1]!.crash();
    await expect(slow).rejects.toThrow("exited");
    // Granted on the repeat request: the helper started after that crash
    // stays.
    granted = true;
    await b.requestPermissions(["accessibility"], { openSettings: true });
    expect(procs).toHaveLength(3);
    await b.close();
  });

  it("shows the indicator again on a restarted helper", async () => {
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    const b = createHelperBridge(() => {
      const f = fakeProcess(({ id, method }) =>
        method === "permissions"
          ? ok(id, { accessibility: true, screenRecording: true })
          : ok(id, null),
      );
      procs.push(f);
      return f.proc;
    });
    const state = { stewardName: "Ada", since: "2026-12-02T00:00:00Z" };
    await b.showIndicator(state);
    procs[0]!.crash();
    await Bun.sleep(1);
    await b.permissions();
    expect(procs[1]!.written.map((w) => w.method)).toEqual([
      "indicator",
      "permissions",
    ]);
    expect(procs[1]!.written[0]!.params).toEqual({ state });
    // Once the Steward is gone, a restart shows nothing.
    await b.showIndicator(null);
    procs[1]!.crash();
    await Bun.sleep(1);
    await b.permissions();
    expect(procs[2]!.written.map((w) => w.method)).toEqual(["permissions"]);
    await b.close();
  });

  it("shows the viewing state again on a restarted helper, alone and alongside the indicator", async () => {
    const procs: Array<ReturnType<typeof fakeProcess>> = [];
    let clock = 1_000;
    const b = createHelperBridge(
      () => {
        const f = fakeProcess(({ id, method }) =>
          method === "permissions"
            ? ok(id, { accessibility: true, screenRecording: true })
            : ok(id, null),
        );
        procs.push(f);
        return f.proc;
      },
      { now: () => clock },
    );
    const viewing = {
      since: "2026-12-07T19:00:00Z",
      viewers: ["person"] as const,
    };
    const control = {
      stewardName: "Ada",
      since: "2026-12-07T19:00:00Z",
    };
    // Viewing only: replays viewing on restart.
    await b.showViewing(viewing);
    procs[0]!.crash();
    await Bun.sleep(1);
    await b.permissions();
    expect(procs[1]!.written.map((w) => w.method)).toEqual([
      "viewing",
      "permissions",
    ]);
    expect(procs[1]!.written[0]!.params).toEqual({ state: viewing });
    // Concurrent control + viewing: replays both on restart.
    await b.showIndicator(control);
    clock += HELPER_LIMITS.crashWindowMs + 1;
    procs[1]!.crash();
    await Bun.sleep(1);
    await b.permissions();
    expect(procs[2]!.written.map((w) => w.method)).toEqual([
      "indicator",
      "viewing",
      "permissions",
    ]);
    expect(procs[2]!.written[0]!.params).toEqual({ state: control });
    expect(procs[2]!.written[1]!.params).toEqual({ state: viewing });
    // Clearing viewing leaves only indicator replaying on restart.
    await b.showViewing(null);
    clock += HELPER_LIMITS.crashWindowMs + 1;
    procs[2]!.crash();
    await Bun.sleep(1);
    await b.permissions();
    expect(procs[3]!.written.map((w) => w.method)).toEqual([
      "indicator",
      "permissions",
    ]);
    // Clearing indicator leaves nothing replaying on restart.
    await b.showIndicator(null);
    clock += HELPER_LIMITS.crashWindowMs + 1;
    procs[3]!.crash();
    await Bun.sleep(1);
    await b.permissions();
    expect(procs[4]!.written.map((w) => w.method)).toEqual(["permissions"]);
    await b.close();
  });

  it("passes on helper warnings, shortened", async () => {
    const events: unknown[] = [];
    const f = fakeProcess(() => undefined);
    const b = createHelperBridge(() => f.proc, {
      onEvent: (e) => void events.push(e),
    });
    const pending = b.permissions();
    f.push(JSON.stringify({ event: "warning", message: "x".repeat(900) }));
    f.push(JSON.stringify({ event: "warning", message: 7 }));
    f.push(JSON.stringify({ id: 1, ok: true, result: {} }));
    await pending.catch(() => undefined);
    expect(events).toEqual([
      { event: "warning", message: "x".repeat(HELPER_LIMITS.maxWarningChars) },
    ]);
    await b.close();
  });

  it("reports a helper it cannot write to", async () => {
    const f = fakeProcess(() => undefined);
    f.proc.write = () => {
      throw new Error("EPIPE");
    };
    const b = createHelperBridge(() => f.proc);
    await expect(b.permissions()).rejects.toThrow("could not reach");
    const c = new AbortController();
    const pending = b.permissions({ signal: c.signal });
    await expect(pending).rejects.toThrow("could not reach");
    await b.close();
  });
});
