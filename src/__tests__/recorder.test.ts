/**
 * BOFF-19528 Stage 2b (macOS): native recording (`onRecordInput`),
 * click-swallowing `pickPoint`, recording indicator (`showRecording` +
 * `showIndicator` recording mode), `DeskMatch.window`, and atomic
 * `expectedWindow` enforcement (`enforcesExpectedWindow: true`).
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createDeskGuard,
  DESK_V3_LIMITS,
  type DeskIndicatorState,
  type DeskPickPointResult,
  type DeskProviderRecordInput,
  type DeskRecordingState,
} from "@vibecontrols/plugin-sdk/desk";
import { runDeskRecordContractSuite } from "@vibecontrols/plugin-sdk/desk/testing";

import { MacDeskBackend } from "../backend.js";
import {
  createHelperBridge,
  type HelperEvent,
  type HelperProcess,
} from "../helper-bridge.js";
import { MacNativeError } from "../native.js";
import { readMatch } from "../v3.js";
import { FakeMacNative } from "./fake-native.js";
import { SAVE } from "./v3-targets.js";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempWorkspace(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "desk-macos-rec-")));
  dirs.push(dir);
  return dir;
}

type HelperReq = {
  id: number;
  method: string;
  params: Record<string, unknown>;
};

function makeScriptedHelper(
  reply: (req: HelperReq, push: (line: string) => void) => unknown,
) {
  const queue: string[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  let exit!: () => void;
  const exited = new Promise<void>((resolve) => {
    exit = resolve;
  });
  const written: HelperReq[] = [];
  const push = (line: string) => {
    queue.push(line);
    wake?.();
  };
  const proc: HelperProcess = {
    write(line) {
      const req = JSON.parse(line) as HelperReq;
      written.push(req);
      const answer = reply(req, push);
      if (answer !== undefined) {
        queueMicrotask(() =>
          push(typeof answer === "string" ? answer : JSON.stringify(answer)),
        );
      }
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

const ok = (id: number, result: unknown = null) => ({ id, ok: true, result });

describe("SDK DeskRecordContractSuite (FakeMacNative)", () => {
  runDeskRecordContractSuite(
    () => {
      const native = new FakeMacNative();
      const backend = new MacDeskBackend(native);
      return {
        backend,
        emitLocalInput: (event) => native.emitRecordInput(event),
        async completePick(result) {
          for (let i = 0; i < 20 && !native.hasPendingPick; i++) {
            await Bun.sleep(1);
          }
          native.completePick(result);
        },
        currentRecordingIndicator: () => native.recording,
        currentIndicator: () =>
          native.indicator
            ? ({
                stewardId: native.indicator.stewardId ?? "steward",
                stewardName: native.indicator.stewardName,
                since: native.indicator.since,
                ...(native.indicator.holderKind
                  ? { holderKind: native.indicator.holderKind }
                  : {}),
                ...(native.indicator.mode
                  ? { mode: native.indicator.mode }
                  : {}),
              } satisfies DeskIndicatorState)
            : null,
      };
    },
    (name, fn) => it(name, fn),
  );
});

describe("SDK DeskRecordContractSuite (createHelperBridge protocol)", () => {
  runDeskRecordContractSuite(
    () => {
      let currentRecording: DeskRecordingState | null = null;
      let currentIndicator: DeskIndicatorState | null = null;
      let activePickId: number | null = null;
      let helperGen = 0;
      const helper = makeScriptedHelper((req) => {
        switch (req.method) {
          case "permissions":
            return ok(req.id, { accessibility: true, screenRecording: true });
          case "record_start":
            helperGen += 1;
            return ok(req.id, { generation: helperGen });
          case "record_stop":
            helperGen += 1;
            return ok(req.id, null);
          case "recording": {
            const state = req.params["state"] as DeskRecordingState | null;
            currentRecording = state ? { ...state } : null;
            return ok(req.id, null);
          }
          case "indicator": {
            const state = req.params["state"] as
              (DeskIndicatorState & { stewardId?: string }) | null;
            currentIndicator = state
              ? {
                  stewardId: state.stewardId ?? "steward",
                  stewardName: state.stewardName,
                  since: state.since,
                  ...(state.holderKind ? { holderKind: state.holderKind } : {}),
                  ...(state.mode ? { mode: state.mode } : {}),
                }
              : null;
            return ok(req.id, null);
          }
          case "viewing":
            return ok(req.id, null);
          case "pick_point":
            activePickId = req.id;
            return undefined; // Completed asynchronously via completePick
          case "cancel":
            if (req.params["target"] === activePickId) activePickId = null;
            return undefined;
          default:
            return ok(req.id, null);
        }
      });
      const native = createHelperBridge(() => helper.proc);
      const backend = new MacDeskBackend(native);
      return {
        backend,
        async emitLocalInput(event) {
          await Bun.sleep(2);
          helper.push(
            JSON.stringify({
              event: "record_input",
              generation: helperGen,
              input: event,
            }),
          );
          await Bun.sleep(2);
        },
        async completePick(result) {
          for (let i = 0; i < 20 && activePickId === null; i++) {
            await Bun.sleep(1);
          }
          const id = activePickId;
          activePickId = null;
          if (id !== null) helper.push(JSON.stringify(ok(id, result)));
        },
        currentRecordingIndicator: () => currentRecording,
        currentIndicator: () => currentIndicator,
      };
    },
    (name, fn) => it(name, fn),
  );
});

describe("capabilities flags (BOFF-19528)", () => {
  it("advertises additive own-data capability flags", () => {
    const backend = new MacDeskBackend(new FakeMacNative());
    const caps = backend.capabilities();
    for (const flag of [
      "nativeRecordInput",
      "nativePickPoint",
      "recordingIndicator",
      "enforcesExpectedWindow",
    ] as const) {
      const desc = Object.getOwnPropertyDescriptor(caps, flag);
      expect(desc).toBeDefined();
      expect(desc && "value" in desc && desc.value).toBe(true);
    }
  });
});

describe("helper bridge native recording protocol (onRecordInput)", () => {
  it("validates frames via parseDeskProviderRecordInput, enforces DR10 redaction on secret and unknown text, drops stale generations and malformed frames", async () => {
    const events: HelperEvent[] = [];
    const helper = makeScriptedHelper((req) =>
      req.method === "record_start"
        ? ok(req.id, { generation: 7 })
        : ok(req.id, null),
    );
    const bridge = createHelperBridge(() => helper.proc, {
      onEvent: (e) => void events.push(e),
    });

    const received: DeskProviderRecordInput[] = [];
    const unsub = bridge.onRecordInput((ev) => void received.push(ev));
    await Bun.sleep(2);
    expect(helper.written.map((w) => w.method)).toEqual(["record_start"]);

    // Stale generation frame must be dropped fail-closed (H6).
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 6,
        input: { kind: "key", keys: ["Enter"] },
      }),
    );

    // Valid pointer, key, AXSecureTextField -> secret (redacted), plain text, missing fieldSecret -> unknown (redacted), window.
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: {
          kind: "pointer",
          x: -50,
          y: 120,
          button: "left",
          count: 1,
          at: "2026-12-09T12:00:00.000Z",
        },
      }),
    );
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: { kind: "key", keys: ["cmd", "s"] },
      }),
    );
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: { kind: "text", text: "hunter2", fieldSecret: "secret" },
      }),
    );
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: { kind: "text", text: "hello", fieldSecret: "plain" },
      }),
    );
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: { kind: "text", text: "ambiguous" },
      }),
    );
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: {
          kind: "window",
          app: "com.apple.TextEdit",
          title: "notes.txt",
          processName: "TextEdit",
        },
      }),
    );

    // Malformed frames must be dropped fail-closed.
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: { kind: "pointer", x: 999_999, y: 0, button: "left" },
      }),
    );
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: {
          kind: "text",
          text: "bad",
          fieldSecret: "secret",
          secret: false,
        },
      }),
    );
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: { kind: "bogus" },
      }),
    );
    helper.push(
      JSON.stringify({ event: "record_input", generation: 7, input: null }),
    );

    await Bun.sleep(5);
    expect(received).toEqual([
      {
        kind: "pointer",
        x: -50,
        y: 120,
        button: "left",
        count: 1,
        at: "2026-12-09T12:00:00.000Z",
      },
      { kind: "key", keys: ["cmd", "s"] },
      { kind: "text", text: "*******", fieldSecret: "secret" },
      { kind: "text", text: "hello", fieldSecret: "plain" },
      { kind: "text", text: "*********", fieldSecret: "unknown" },
      {
        kind: "window",
        app: "com.apple.TextEdit",
        title: "notes.txt",
        processName: "TextEdit",
      },
    ]);

    unsub();
    unsub(); // idempotent
    await Bun.sleep(2);
    expect(helper.written.map((w) => w.method)).toEqual([
      "record_start",
      "record_stop",
    ]);

    // Late frames after unsubscribe are dropped.
    helper.push(
      JSON.stringify({
        event: "record_input",
        generation: 7,
        input: { kind: "key", keys: ["Enter"] },
      }),
    );
    await Bun.sleep(2);
    expect(received).toHaveLength(6);
    expect(events).toEqual([]);
  });

  it("refcounts multiple subscribers, isolates throwing listeners, and cleans up on record_start error, crash, and close", async () => {
    const warnings: HelperEvent[] = [];
    let failStart = false;
    let gen = 0;
    const procs: Array<ReturnType<typeof makeScriptedHelper>> = [];
    const bridge = createHelperBridge(
      () => {
        const h = makeScriptedHelper((req) => {
          if (req.method === "record_start") {
            if (failStart) {
              return {
                id: req.id,
                ok: false,
                error: {
                  code: "PERMISSION_DENIED",
                  message: "no accessibility",
                  permission: "accessibility",
                },
              };
            }
            gen += 1;
            return ok(req.id, { generation: gen });
          }
          return ok(req.id, null);
        });
        procs.push(h);
        return h.proc;
      },
      { onEvent: (e) => void warnings.push(e) },
    );

    // Multiple subscribers: record_start once, record_stop only when last unsubscribes.
    const got: DeskProviderRecordInput[] = [];
    const unsub1 = bridge.onRecordInput(() => {
      throw new Error("boom");
    });
    const unsub2 = bridge.onRecordInput((ev) => void got.push(ev));
    await Bun.sleep(2);
    // Untagged frame must be dropped fail-closed (M4).
    procs[0]!.push(
      JSON.stringify({
        event: "record_input",
        input: { kind: "key", keys: ["Escape"] },
      }),
    );
    procs[0]!.push(
      JSON.stringify({
        event: "record_input",
        generation: gen,
        input: { kind: "key", keys: ["Tab"] },
      }),
    );
    await Bun.sleep(2);
    expect(got).toEqual([{ kind: "key", keys: ["Tab"] }]);
    expect(
      warnings.some((w) => w.event === "warning" && w.message.includes("boom")),
    ).toBe(true);

    unsub1();
    await Bun.sleep(2);
    expect(procs[0]!.written.map((w) => w.method)).toEqual(["record_start"]);
    unsub2();
    await Bun.sleep(2);
    expect(procs[0]!.written.map((w) => w.method)).toEqual([
      "record_start",
      "record_stop",
    ]);

    // Helper crash clears active recording cleanly and unsub remains idempotent.
    const afterCrash: DeskProviderRecordInput[] = [];
    const crashUnsub = bridge.onRecordInput((ev) => void afterCrash.push(ev));
    await Bun.sleep(2);
    procs[0]!.crash();
    await Bun.sleep(5);
    crashUnsub();

    // record_start failure emits warning and sends best-effort record_stop.
    failStart = true;
    const errUnsub = bridge.onRecordInput(() => {});
    await Bun.sleep(5);
    expect(
      warnings.some(
        (w) =>
          w.event === "warning" &&
          w.message.includes("could not start native recording"),
      ),
    ).toBe(true);
    errUnsub();

    // close() while recording sends record_stop + recording(null) before shutdown.
    failStart = false;
    const closeUnsub = bridge.onRecordInput(() => {});
    await bridge.showRecording({
      recordingId: "rec-1",
      label: "FluidGrids recording",
      since: "2026-12-09T00:00:00.000Z",
      holderKind: "workflow",
    });
    await Bun.sleep(2);
    await bridge.close();
    const lastMethods = procs.at(-1)!.written.map((w) => w.method);
    const stopIdx = lastMethods.lastIndexOf("record_stop");
    const recClearIdx = lastMethods.lastIndexOf("recording");
    const shutdownIdx = lastMethods.lastIndexOf("shutdown");
    expect(stopIdx).toBeGreaterThan(-1);
    expect(recClearIdx).toBeGreaterThan(-1);
    expect(shutdownIdx).toBeGreaterThan(stopIdx);
    expect(shutdownIdx).toBeGreaterThan(recClearIdx);
    closeUnsub();
    // Subscribing after close is a safe no-op.
    const noopUnsub = bridge.onRecordInput(() => {});
    noopUnsub();
  });

  it("fails closed when record_start omits recording generation (M4)", async () => {
    const warnings: HelperEvent[] = [];
    const helper = makeScriptedHelper((req) => ok(req.id, null));
    const bridge = createHelperBridge(() => helper.proc, {
      onEvent: (e) => void warnings.push(e),
    });
    const got: DeskProviderRecordInput[] = [];
    const unsub = bridge.onRecordInput((ev) => void got.push(ev));
    await Bun.sleep(5);
    helper.push(
      JSON.stringify({
        event: "record_input",
        input: { kind: "key", keys: ["Enter"] },
      }),
    );
    await Bun.sleep(2);
    expect(got).toEqual([]);
    expect(
      warnings.some(
        (w) =>
          w.event === "warning" &&
          w.message.includes("omitted recording generation"),
      ),
    ).toBe(true);
    expect(helper.written.some((w) => w.method === "record_stop")).toBe(true);
    unsub();
    await bridge.close();
  });

  it("sends record_stop if unsubscribed before record_start resolves", async () => {
    let startReqId: number | null = null;
    const helper = makeScriptedHelper((req) => {
      if (req.method === "record_start") {
        startReqId = req.id;
        return undefined;
      }
      return ok(req.id, null);
    });
    const bridge = createHelperBridge(() => helper.proc);
    const unsub = bridge.onRecordInput(() => {});
    unsub();
    expect(startReqId).not.toBeNull();
    helper.push(JSON.stringify(ok(startReqId!, null)));
    await Bun.sleep(5);
    expect(
      helper.written.filter((w) => w.method === "record_stop").length,
    ).toBeGreaterThanOrEqual(1);
    await bridge.close();
  });

  it("MacDeskBackend.close() unsubscribes active record listeners before closing native", async () => {
    const native = new FakeMacNative();
    const warnings: string[] = [];
    const backend = new MacDeskBackend(native, {
      onWarn: (m) => void warnings.push(m),
    });
    const got: DeskProviderRecordInput[] = [];
    backend.onRecordInput((ev) => void got.push(ev));
    expect(native.recordListenerCount).toBe(1);
    // Malformed event injected directly into native bridge is filtered fail-closed by backend too.
    native.emitRecordInput({
      kind: "pointer",
      x: 999_999,
      y: 10,
      button: "left",
    } as DeskProviderRecordInput);
    expect(got).toEqual([]);
    await backend.close();
    expect(native.recordListenerCount).toBe(0);
    expect(native.calls.map((c) => c.method)).toEqual([
      "record_start",
      "record_stop",
    ]);
    expect(native.closed).toBe(true);
    expect(warnings).toEqual([]);
  });
});

describe("helper bridge and backend pickPoint", () => {
  it("resolves coordinates on click, returns null on cancel/abort/timeout/malformed/crash, and sends cancel to helper", async () => {
    const pendingIds: number[] = [];
    const helper = makeScriptedHelper((req) => {
      if (req.method === "pick_point") {
        pendingIds.push(req.id);
        return undefined;
      }
      return ok(req.id, null);
    });
    const bridge = createHelperBridge(() => helper.proc);

    // Invalid timeoutMs -> null without calling helper.
    expect(await bridge.pickPoint({ timeoutMs: 0 })).toBeNull();
    expect(
      await bridge.pickPoint({
        timeoutMs: DESK_V3_LIMITS.pickTimeoutMaxMs + 1,
      }),
    ).toBeNull();
    expect(await bridge.pickPoint({ timeoutMs: Number.NaN })).toBeNull();
    expect(helper.written).toEqual([]);

    // Valid click with negative monitor coordinates.
    const p1 = bridge.pickPoint({ timeoutMs: 2_000 });
    await Bun.sleep(2);
    helper.push(
      JSON.stringify(
        ok(pendingIds.shift()!, { x: -400, y: 250, button: "right" }),
      ),
    );
    expect(await p1).toEqual({ x: -400, y: 250, button: "right" });

    // Malformed helper response fails closed to null.
    const pBad = bridge.pickPoint({ timeoutMs: 2_000 });
    await Bun.sleep(2);
    helper.push(
      JSON.stringify(
        ok(pendingIds.shift()!, { x: 99_999, y: 0, button: "left" }),
      ),
    );
    expect(await pBad).toBeNull();

    // Abort signal cancels helper pick_point.
    const ac = new AbortController();
    const pAbort = bridge.pickPoint({ timeoutMs: 5_000, signal: ac.signal });
    await Bun.sleep(2);
    const abortTarget = pendingIds.shift()!;
    ac.abort();
    expect(await pAbort).toBeNull();
    expect(helper.written.at(-1)).toMatchObject({
      method: "cancel",
      params: { target: abortTarget },
    });

    // Timeout cancels helper pick_point and resolves null.
    const pTimeout = bridge.pickPoint({ timeoutMs: 20 });
    expect(await pTimeout).toBeNull();
    const timeoutTarget = pendingIds.shift()!;
    expect(
      helper.written.some(
        (w) => w.method === "cancel" && w.params["target"] === timeoutTarget,
      ),
    ).toBe(true);

    // Concurrent pick cancels the earlier one.
    const first = bridge.pickPoint({ timeoutMs: 5_000 });
    await Bun.sleep(2);
    const second = bridge.pickPoint({ timeoutMs: 5_000 });
    await Bun.sleep(2);
    expect(await first).toBeNull();
    const secondId = pendingIds.at(-1)!;
    helper.push(JSON.stringify(ok(secondId, { x: 10, y: 20 })));
    expect(await second).toEqual({ x: 10, y: 20 });

    // Helper crash during pick resolves null.
    const pCrash = bridge.pickPoint({ timeoutMs: 5_000 });
    await Bun.sleep(2);
    helper.crash();
    expect(await pCrash).toBeNull();
  });

  it("MacDeskBackend.pickPoint returns null and warns when Accessibility permission is off", async () => {
    const warnings: string[] = [];
    const native = new FakeMacNative({ permissions: { accessibility: false } });
    const backend = new MacDeskBackend(native, {
      onWarn: (m) => void warnings.push(m),
    });
    expect(await backend.pickPoint({ timeoutMs: 500 })).toBeNull();
    expect(warnings[0]).toContain("Accessibility");
    expect(native.calls.some((c) => c.method === "pick_point")).toBe(false);
  });

  it("MacDeskBackend.pickPoint validates native result fail-closed", async () => {
    const native = new FakeMacNative();
    const backend = new MacDeskBackend(native);
    const p = backend.pickPoint({ timeoutMs: 1_000 });
    await Bun.sleep(2);
    native.completePick({ x: 999_999, y: 1 } as DeskPickPointResult);
    expect(await p).toBeNull();
  });

  it("MacDeskBackend.pickPoint enforces timeout across stalled permission checks (M6)", async () => {
    const native = new FakeMacNative();
    native.hang = "permissions";
    const backend = new MacDeskBackend(native);
    const started = performance.now();
    const res = await backend.pickPoint({ timeoutMs: 25 });
    const elapsed = performance.now() - started;
    expect(res).toBeNull();
    expect(elapsed).toBeLessThan(200);
    expect(native.calls.some((c) => c.method === "pick_point")).toBe(false);
  });

  it("local Stop event aborts a pickPoint still awaiting permissions before pick_point is sent", async () => {
    let permReqId: number | null = null;
    const helper = makeScriptedHelper((req) => {
      if (req.method === "permissions") {
        permReqId = req.id;
        return undefined; // Hold permissions response until after local kill.
      }
      return ok(req.id, null);
    });
    const bridge = createHelperBridge(() => helper.proc);
    const backend = new MacDeskBackend(bridge);
    const pendingPick = backend.pickPoint({ timeoutMs: 5_000 });
    await Bun.sleep(2);
    expect(permReqId).not.toBeNull();
    // Simulate pressing local Stop / Ctrl-Opt-Cmd-K on the Mac.
    helper.push(JSON.stringify({ event: "kill", source: "menu" }));
    await Bun.sleep(2);
    // Even if permissions answers right after, pick_point must never arm.
    helper.push(
      JSON.stringify(
        ok(permReqId!, { accessibility: true, screenRecording: true }),
      ),
    );
    expect(await pendingPick).toBeNull();
    expect(helper.written.some((w) => w.method === "pick_point")).toBe(false);
    await backend.close();
  });

  it("first pickPoint refuses without arming when local Stop advances killEpoch during permission preflight", async () => {
    const helper = makeScriptedHelper((req) => {
      if (req.method === "permissions") {
        // Local Stop already bumped killEpoch from 0 to 1 before async kill event arrived.
        return ok(req.id, {
          accessibility: true,
          screenRecording: true,
          killEpoch: 1,
        });
      }
      return ok(req.id, { x: 10, y: 20, button: "left" });
    });
    const bridge = createHelperBridge(() => helper.proc);
    const backend = new MacDeskBackend(bridge);
    expect(await backend.pickPoint({ timeoutMs: 2_000 })).toBeNull();
    expect(helper.written.some((w) => w.method === "pick_point")).toBe(false);
    await backend.close();
  });

  it("pickPoint carries preflight expectedKillEpoch so a post-preflight local kill refuses arming", async () => {
    const helper = makeScriptedHelper((req) => {
      if (req.method === "permissions") {
        return ok(req.id, {
          accessibility: true,
          screenRecording: true,
          killEpoch: 0,
        });
      }
      if (req.method === "pick_point") {
        // Simulate helper rejecting because local kill bumped killEpoch to 1 before pick_point arrived.
        if (req.params["expectedKillEpoch"] === 0) {
          return {
            id: req.id,
            ok: false,
            error: {
              code: "CANCELLED",
              message: "stopped by local kill switch",
            },
          };
        }
        return ok(req.id, { x: 10, y: 20, button: "left" });
      }
      return ok(req.id, null);
    });
    const bridge = createHelperBridge(() => helper.proc);
    const backend = new MacDeskBackend(bridge);
    expect(await backend.pickPoint({ timeoutMs: 2_000 })).toBeNull();
    const pickCall = helper.written.find((w) => w.method === "pick_point");
    expect(pickCall?.params["expectedKillEpoch"]).toBe(0);
    await backend.close();
  });
});

describe("recording indicator (showRecording and showIndicator mode)", () => {
  it("replays recording indicator after helper restart and stays independent of control/viewing", async () => {
    const procs: Array<ReturnType<typeof makeScriptedHelper>> = [];
    const bridge = createHelperBridge(() => {
      const h = makeScriptedHelper((req) => ok(req.id, null));
      procs.push(h);
      return h.proc;
    });
    const recState: DeskRecordingState = {
      recordingId: "rec-42",
      label: "FluidGrids recording — Stop",
      since: "2026-12-09T10:00:00.000Z",
      holderKind: "workflow",
    };
    await bridge.showRecording(recState);
    expect(procs[0]!.written.at(-1)).toMatchObject({
      method: "recording",
      params: { state: recState },
    });

    // Crash and next call replays recording state automatically.
    procs[0]!.crash();
    await Bun.sleep(5);
    await bridge.key(["a"]);
    expect(procs[1]!.written.map((w) => w.method)).toEqual([
      "recording",
      "key",
    ]);
    expect(procs[1]!.written[0]?.params).toEqual({ state: recState });

    // Clearing indicator or viewing does not clear recording.
    await bridge.showIndicator(null);
    await bridge.showViewing(null);
    procs[1]!.crash();
    await Bun.sleep(5);
    await bridge.key(["b"]);
    expect(procs[2]!.written.map((w) => w.method)).toEqual([
      "recording",
      "key",
    ]);

    // Clearing recording stops replay.
    await bridge.showRecording(null);
    await bridge.close();
  });

  it("MacDeskBackend warns and never throws on malformed recording state or invalid indicator mode", async () => {
    const warnings: string[] = [];
    const native = new FakeMacNative();
    const backend = new MacDeskBackend(native, {
      onWarn: (m) => void warnings.push(m),
    });
    backend.showRecording({
      recordingId: "",
      label: "bad\u202Elabel",
      since: "not-a-timestamp",
      holderKind: "workflow",
    });
    expect(native.recording).toBeNull();
    expect(warnings[0]).toContain("malformed recording indicator state");

    backend.showIndicator({
      stewardName: "Ada",
      since: "2026-12-09T00:00:00.000Z",
      mode: "invalid" as unknown as "recording",
    });
    await Bun.sleep(2);
    expect(warnings[1]).toContain("unknown indicator mode");
    expect(native.indicator?.mode).toBeUndefined();

    native.failNext = {
      method: "recording",
      error: new Error("overlay failed"),
    };
    backend.showRecording({
      recordingId: "rec-ok",
      label: "FluidGrids recording",
      since: "2026-12-09T00:00:00.000Z",
      holderKind: "workflow",
    });
    await Bun.sleep(2);
    expect(warnings[2]).toContain("overlay failed");
  });
});

describe("DeskMatch.window and atomic expectedWindow", () => {
  it("populates DeskMatch.window on find and fails closed on malformed window metadata", async () => {
    const native = new FakeMacNative();
    const backend = new MacDeskBackend(native);
    const guard = createDeskGuard(backend, {
      workspaceFolder: tempWorkspace(),
    });
    const found = await guard.act({
      deskId: "mac-1",
      fencingToken: "1",
      idempotencyKey: "find-win-1",
      timeoutMs: 2_000,
      deskContractVersion: 3,
      action: { type: "find", target: SAVE },
    });
    expect(found.ok).toBe(true);
    expect(found.matches?.[0]?.window).toEqual({
      app: "com.apple.TextEdit",
      title: "notes.txt",
      processName: "TextEdit",
      className: "AXStandardWindow",
    });

    // readMatch rejects malformed window metadata fail-closed.
    expect(
      readMatch({
        ref: "a1",
        role: "AXButton",
        enabled: true,
        visible: true,
        bounds: { x: 0, y: 0, w: 10, h: 10 },
        window: { app: "bad\u202Eapp" },
      }),
    ).toBeNull();
    expect(
      readMatch({
        ref: "a1",
        role: "AXButton",
        enabled: true,
        visible: true,
        bounds: { x: 0, y: 0, w: 10, h: 10 },
        window: "not-an-object",
      }),
    ).toBeNull();
  });

  it("enforces atomic expectedWindow on type behind createDeskGuard (match, mismatch, locked screen, malformed)", async () => {
    const native = new FakeMacNative({
      front: { name: "TextEdit", bundleId: "com.apple.TextEdit", pid: 101 },
    });
    native.frontWindowTitle = "notes.txt";
    const backend = new MacDeskBackend(native);
    const guard = createDeskGuard(backend, {
      workspaceFolder: tempWorkspace(),
    });
    let seq = 0;
    const runType = (
      expectedWindow: {
        app: string;
        processName: string;
        windowTitle?: string;
      },
      version: 2 | 3 = 3,
    ) =>
      guard.act({
        deskId: "mac-1",
        fencingToken: "1",
        idempotencyKey: `ew-${++seq}`,
        timeoutMs: 2_000,
        ...(version === 3 ? { deskContractVersion: 3 } : {}),
        action: { type: "type", text: "secret-free", expectedWindow },
      });

    // Exact match succeeds.
    const okRes = await runType({
      app: "com.apple.TextEdit",
      processName: "TextEdit",
      windowTitle: "notes.txt",
    });
    expect(okRes.ok).toBe(true);

    // Mismatched app refuses with UNEXPECTED_WINDOW.
    const wrongApp = await runType({
      app: "com.apple.Safari",
      processName: "Safari",
      windowTitle: "notes.txt",
    });
    expect(wrongApp.ok).toBe(false);
    expect(wrongApp.error?.code).toBe("UNEXPECTED_WINDOW");
    expect(wrongApp.error?.detail).toEqual({ reason: "window_mismatch" });

    // Mismatched windowTitle refuses with UNEXPECTED_WINDOW.
    const wrongTitle = await runType({
      app: "com.apple.TextEdit",
      processName: "TextEdit",
      windowTitle: "other.txt",
    });
    expect(wrongTitle.ok).toBe(false);
    expect(wrongTitle.error?.code).toBe("UNEXPECTED_WINDOW");

    // Screen locked refuses with UNEXPECTED_WINDOW (detail.reason = "locked").
    native.screenLocked = true;
    const lockedRes = await runType({
      app: "com.apple.TextEdit",
      processName: "TextEdit",
      windowTitle: "notes.txt",
    });
    expect(lockedRes.ok).toBe(false);
    expect(lockedRes.error?.code).toBe("UNEXPECTED_WINDOW");
    expect(lockedRes.error?.detail).toEqual({ reason: "locked" });

    // Direct backend call with malformed, null, or conflicting expectedWindow fails closed before helper.
    native.screenLocked = false;
    const beforeCalls = native.calls.length;
    const malformedRes = await backend.act(
      {
        type: "type",
        text: "x",
        expectedWindow: { app: "../evil", processName: "TextEdit" },
      },
      { deskId: "mac-1", signal: new AbortController().signal, paths: {} },
    );
    expect(malformedRes.ok).toBe(false);
    expect(malformedRes.error?.code).toBe("UNEXPECTED_WINDOW");

    const nullRes = await backend.act(
      {
        type: "type",
        text: "x",
        expectedWindow: null as unknown as { app: string; processName: string },
      },
      { deskId: "mac-1", signal: new AbortController().signal, paths: {} },
    );
    expect(nullRes.ok).toBe(false);
    expect(nullRes.error?.code).toBe("UNEXPECTED_WINDOW");

    const conflictRes = await backend.act(
      {
        type: "type",
        text: "x",
        expectedWindow: { app: "com.apple.TextEdit", processName: "TextEdit" },
      },
      {
        deskId: "mac-1",
        signal: new AbortController().signal,
        paths: {},
        expectedWindow: { app: "com.apple.Safari", processName: "Safari" },
      },
    );
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.error?.code).toBe("UNEXPECTED_WINDOW");
    expect(conflictRes.error?.detail).toEqual({
      reason: "conflicting_binding",
    });
    expect(native.calls.length).toBe(beforeCalls);
  });

  it("helper bridge forwards expectedWindow on type, rejects malformed/null bindings fail-closed, and preserves UNEXPECTED_WINDOW", async () => {
    const helper = makeScriptedHelper((req) => {
      if (req.method === "type") {
        const ew = req.params["expectedWindow"] as
          | { app: string; processName: string; windowTitle?: string }
          | undefined;
        if (ew?.app === "com.apple.Safari") {
          return {
            id: req.id,
            ok: false,
            error: {
              code: "UNEXPECTED_WINDOW",
              message: "frontmost window does not match expectedWindow",
              detail: { reason: "window_mismatch" },
            },
          };
        }
        return ok(req.id, null);
      }
      return ok(req.id, null);
    });
    const bridge = createHelperBridge(() => helper.proc);
    const badBridgeErr = await bridge
      .type("hi", undefined, {
        expectedWindow: null as unknown as { app: string; processName: string },
      })
      .catch((e: unknown) => e);
    expect(badBridgeErr).toBeInstanceOf(MacNativeError);
    expect(badBridgeErr).toMatchObject({ code: "UNEXPECTED_WINDOW" });
    expect(helper.written).toEqual([]);

    await bridge.type("hi", undefined, {
      expectedWindow: {
        app: "com.apple.TextEdit",
        processName: "TextEdit",
        windowTitle: "notes.txt",
      },
    });
    expect(helper.written[0]?.params).toEqual({
      text: "hi",
      expectedWindow: {
        app: "com.apple.TextEdit",
        processName: "TextEdit",
        windowTitle: "notes.txt",
      },
    });
    const err = await bridge
      .type("hi", undefined, {
        expectedWindow: { app: "com.apple.Safari", processName: "Safari" },
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MacNativeError);
    expect(err).toMatchObject({
      code: "UNEXPECTED_WINDOW",
      detail: { reason: "window_mismatch" },
    });
    await bridge.close();
  });
});
