/**
 * {@link MacNativeBridge} over the Swift helper (JSON lines, protocol in
 * `native.ts`). The transport is a {@link SpawnHelper}: in production the
 * helper app opened through LaunchServices and a private Unix socket
 * (`helper-launch.ts`).
 *
 * The helper starts on the first call and is restarted after it exits. A
 * helper that keeps crashing (three exits within ten seconds, or three starts
 * in a row that never connected) is not
 * restarted again until the plugin restarts, and every call fails with
 * HELPER_FAILED. A cancelled call is answered at once; the helper is told to
 * stop the work (`cancel`) and its late answer is ignored.
 */
import {
  DESK_V3_LIMITS,
  type DeskPickPointResult,
  type DeskProviderRecordInput,
  parseDeskPickPointResult,
  parseDeskProviderRecordInput,
  parseDeskWindowBinding,
  resolveDeskFieldSecret,
} from "@vibecontrols/plugin-sdk/desk";

import {
  type CallOptions,
  type MacAppInfo,
  type MacAxNode,
  type MacIndicatorState,
  type MacNativeBridge,
  MacNativeError,
  type MacNativeErrorCode,
  type MacPermission,
  type MacPermissions,
  type MacPickPointOptions,
  type MacRecordingState,
  type MacSnapshot,
  type MacTarget,
  type MacV3Method,
  type MacViewingState,
  type TypeCallOptions,
} from "./native.js";

/** A running helper, as {@link createHelperBridge} sees it. */
export interface HelperProcess {
  write(line: string): void;
  /** The helper's output split into lines. Ends when the helper is gone. */
  lines: AsyncIterable<string>;
  kill(): void;
  /**
   * Settles when the helper is gone. A string value says why, and becomes
   * the message of the calls that were waiting.
   */
  exited: Promise<unknown>;
  /**
   * Settles when the helper is connected, for transports that can tell. A
   * helper that exits before this settles never started, which counts
   * towards giving up however slowly it fails.
   */
  connected?: Promise<void>;
}

export type SpawnHelper = () => HelperProcess;

/** Unsolicited lines from the helper (no `id`). */
export type HelperEvent =
  | { event: "kill"; source: "menu" | "hotkey" }
  /** Something the person should know, for example a dead kill hotkey. */
  | { event: "warning"; message: string };

export interface HelperBridgeOptions {
  now?: () => number;
  /**
   * The person pressed "Stop Steward" in the menu bar or the hotkey, or the
   * helper reported a problem it cannot answer to a call.
   */
  onEvent?: (event: HelperEvent) => void;
}

export const HELPER_LIMITS = {
  /** Longest wait for one helper call. The desk guard's timeout is shorter. */
  callTimeoutMs: 130_000,
  /**
   * Exits within {@link crashWindowMs}, or starts in a row that never
   * connected, after which the helper is given up.
   */
  maxCrashes: 3,
  crashWindowMs: 10_000,
  /** The longest warning text passed on from the helper. */
  maxWarningChars: 500,
} as const;

const ERROR_CODES: ReadonlySet<MacNativeErrorCode> = new Set([
  "PERMISSION_DENIED",
  "TARGET_NOT_FOUND",
  "CANCELLED",
  "UNSUPPORTED",
  "HELPER_FAILED",
  "DESK_UNAVAILABLE",
  "UNSUPPORTED_ON_DESK",
  "TIMEOUT",
  "LOCAL_CONSENT_OFF",
  "UNEXPECTED_WINDOW",
]);

type Json = Record<string, unknown>;

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface Pending {
  resolve: (value: unknown) => void;
  reject: (err: MacNativeError) => void;
  timer: ReturnType<typeof setTimeout>;
}

const isErrorCode = (v: unknown): v is MacNativeErrorCode =>
  // Widening the set to strings only lets `has` take any string.
  typeof v === "string" && (ERROR_CODES as ReadonlySet<string>).has(v);

function parseError(value: unknown): MacNativeError {
  if (!isRecord(value))
    return new MacNativeError("HELPER_FAILED", "the helper failed");
  const code = isErrorCode(value["code"]) ? value["code"] : "HELPER_FAILED";
  const message =
    typeof value["message"] === "string"
      ? value["message"].slice(0, 500)
      : code;
  const permission =
    value["permission"] === "accessibility" ||
    value["permission"] === "screenRecording"
      ? value["permission"]
      : undefined;
  const detail = isRecord(value["detail"]) ? value["detail"] : undefined;
  return new MacNativeError(code, message, permission, detail);
}

function parsePermissions(value: unknown): MacPermissions {
  if (
    !isRecord(value) ||
    typeof value["accessibility"] !== "boolean" ||
    typeof value["screenRecording"] !== "boolean"
  ) {
    throw new MacNativeError(
      "HELPER_FAILED",
      "the helper sent malformed permissions",
    );
  }
  return {
    accessibility: value["accessibility"],
    screenRecording: value["screenRecording"],
  };
}

function parseApp(value: unknown): MacAppInfo | null {
  if (value === null) return null;
  if (!isRecord(value) || typeof value["name"] !== "string") {
    throw new MacNativeError(
      "HELPER_FAILED",
      "the helper sent a malformed app",
    );
  }
  return {
    name: value["name"],
    ...(typeof value["bundleId"] === "string"
      ? { bundleId: value["bundleId"] }
      : {}),
    ...(typeof value["pid"] === "number" ? { pid: value["pid"] } : {}),
  };
}

const MAX_DEPTH = 64;

function parseNode(value: unknown, depth: number): MacAxNode {
  if (
    depth > MAX_DEPTH ||
    !isRecord(value) ||
    typeof value["ref"] !== "string" ||
    typeof value["role"] !== "string"
  ) {
    throw new MacNativeError(
      "HELPER_FAILED",
      "the helper sent a malformed snapshot",
    );
  }
  const node: MacAxNode = { ref: value["ref"], role: value["role"] };
  if (typeof value["name"] === "string") node.name = value["name"];
  if (value["secure"] === true) node.secure = true;
  // Never pass on the value of a secure field, whatever the helper sent.
  else if (typeof value["value"] === "string") node.value = value["value"];
  if (Array.isArray(value["children"])) {
    node.children = value["children"].map((c) => parseNode(c, depth + 1));
  }
  return node;
}

function parseEvent(msg: Json): HelperEvent | null {
  if (msg["event"] === "warning" && typeof msg["message"] === "string") {
    return {
      event: "warning",
      message: msg["message"].slice(0, HELPER_LIMITS.maxWarningChars),
    };
  }
  if (msg["event"] !== "kill") return null;
  return {
    event: "kill",
    source: msg["source"] === "hotkey" ? "hotkey" : "menu",
  };
}

function parseRecordInputFrame(raw: unknown): DeskProviderRecordInput | null {
  const parsed = parseDeskProviderRecordInput(raw);
  if (!parsed.ok) return null;
  if (parsed.value.kind === "text") {
    const fieldSecret = resolveDeskFieldSecret(parsed.value);
    // DR10 fail-closed: enforce redaction at the TS boundary for any text not
    // affirmatively classified as "plain" ("secret" or "unknown").
    const text =
      fieldSecret === "plain"
        ? parsed.value.text
        : "*".repeat(
            Math.max(
              1,
              Math.min(
                parsed.value.text.length,
                DESK_V3_LIMITS.recordTextChars,
              ),
            ),
          );
    return {
      kind: "text",
      text,
      fieldSecret,
      ...(parsed.value.at !== undefined ? { at: parsed.value.at } : {}),
    };
  }
  return parsed.value;
}

export function createHelperBridge(
  spawn: SpawnHelper,
  options: HelperBridgeOptions = {},
): MacNativeBridge {
  const now = options.now ?? Date.now;
  let proc: HelperProcess | null = null;
  let nextId = 1;
  const pending = new Map<number, Pending>();
  const crashes: number[] = [];
  let failedStarts = 0;
  let lastExit = "";
  let starts = 0;
  let replayIndicator = false;
  let replayViewing = false;
  let replayRecording = false;
  // The indicator the desk last asked for: a restarted helper shows it again,
  // so a Steward never keeps control of the Mac without it.
  let indicator: MacIndicatorState | null = null;
  // The live-view state the desk last asked for (BOFF-19327): a restarted
  // helper shows "being viewed" again too.
  let viewing: MacViewingState | null = null;
  // The recording indicator state (BOFF-19528): independent of indicator/viewing.
  let recording: MacRecordingState | null = null;
  // Native local recording listeners (`record_start` / `record_stop`, BOFF-19528).
  const recordListeners = new Set<(event: DeskProviderRecordInput) => void>();
  let recordActive = false;
  let recordGen = 0;
  let recordAcknowledged = false;
  let acknowledgedHelperGen: number | null = null;
  let activePickAbort: AbortController | null = null;
  // Every helper instance begins at killEpoch 0, giving pick preflight an
  // immediate baseline even on the first pick before any permissions reply.
  let lastKillEpoch = 0;
  const localKillListeners = new Set<() => void>();

  const observeKillEpoch = (value: unknown) => {
    if (
      isRecord(value) &&
      typeof value["killEpoch"] === "number" &&
      Number.isSafeInteger(value["killEpoch"]) &&
      value["killEpoch"] >= 0
    ) {
      lastKillEpoch = value["killEpoch"];
    }
  };
  // Helpers stopped on purpose to start a fresh one: their exit is no crash
  // and fails no call (the calls in flight belong to the new helper).
  const retired = new WeakSet<HelperProcess>();
  let givenUp = false;
  let closed = false;

  const failAll = (err: MacNativeError) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(err);
    }
  };

  const onLine = (sourceChild: HelperProcess, line: string) => {
    if (sourceChild !== proc) return; // Ignore lines from retired or stale helpers (H6).
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // Not protocol output (a stray log line): ignore it.
    }
    if (!isRecord(msg)) return;
    if (typeof msg["id"] !== "number") {
      if (msg["event"] === "record_input") {
        if (
          closed ||
          !recordActive ||
          !recordAcknowledged ||
          recordListeners.size === 0
        ) {
          return;
        }
        // Reject untagged or stale-generation frames fail-closed (H6 / M4).
        const frameGen = msg["generation"];
        if (
          acknowledgedHelperGen === null ||
          typeof frameGen !== "number" ||
          !Number.isSafeInteger(frameGen) ||
          frameGen !== acknowledgedHelperGen
        ) {
          return;
        }
        const parsed = parseRecordInputFrame(msg["input"]);
        if (!parsed) return; // Fail closed on malformed helper frames.
        for (const listener of [...recordListeners]) {
          try {
            listener(parsed);
          } catch (err) {
            options.onEvent?.({
              event: "warning",
              message:
                `record input listener threw: ${err instanceof Error ? err.message : String(err)}`.slice(
                  0,
                  HELPER_LIMITS.maxWarningChars,
                ),
            });
          }
        }
        return;
      }
      const event = parseEvent(msg);
      if (event) {
        if (event.event === "kill") {
          observeKillEpoch(msg);
          if (activePickAbort) {
            activePickAbort.abort();
            activePickAbort = null;
          }
          for (const listener of [...localKillListeners]) {
            try {
              listener();
            } catch {
              // Never block kill propagation.
            }
          }
        }
        options.onEvent?.(event);
      }
      return;
    }
    const p = pending.get(msg["id"]);
    if (!p) return; // Cancelled or timed out already.
    pending.delete(msg["id"]);
    clearTimeout(p.timer);
    if (msg["ok"] === true) p.resolve(msg["result"] ?? null);
    else p.reject(parseError(msg["error"]));
  };

  const start = (): HelperProcess => {
    if (proc) return proc;
    if (givenUp) {
      throw new MacNativeError(
        "HELPER_FAILED",
        `the macOS desk helper keeps crashing${lastExit ? ` (last: ${lastExit})` : ""}; restart the agent to try again`,
      );
    }
    const child = spawn();
    proc = child;
    starts += 1;
    lastKillEpoch = 0;
    replayIndicator = starts > 1 && indicator !== null;
    replayViewing = starts > 1 && viewing !== null;
    replayRecording = starts > 1 && recording !== null;
    let didConnect = child.connected === undefined;
    void child.connected?.then(() => {
      didConnect = true;
    });
    void (async () => {
      try {
        for await (const line of child.lines) onLine(child, line);
      } catch {
        // The stream broke; the exit handler below cleans up.
      }
    })();
    void child.exited.then((reason: unknown) => {
      if (proc === child) proc = null;
      if (retired.has(child)) return;
      lastExit =
        typeof reason === "string" && reason
          ? reason
          : "the macOS desk helper exited";
      recordGen += 1;
      recordActive = false;
      recordAcknowledged = false;
      acknowledgedHelperGen = null;
      lastKillEpoch = 0;
      recordListeners.clear();
      failAll(new MacNativeError("HELPER_FAILED", lastExit));
      if (closed) return;
      // A start that never connected (a helper macOS refuses to open, or one
      // that dies at once) may fail slower than the crash window, so these
      // are counted in a row instead.
      if (!didConnect) {
        failedStarts += 1;
        if (failedStarts >= HELPER_LIMITS.maxCrashes) givenUp = true;
      } else {
        failedStarts = 0;
      }
      const t = now();
      crashes.push(t);
      while (crashes.length && t - crashes[0]! > HELPER_LIMITS.crashWindowMs)
        crashes.shift();
      if (crashes.length >= HELPER_LIMITS.maxCrashes) givenUp = true;
    });
    return child;
  };

  const call = (
    method: string,
    params: Json,
    options: CallOptions = {},
  ): Promise<unknown> => {
    if (closed) {
      return Promise.reject(
        new MacNativeError("HELPER_FAILED", "the macOS desk is closed"),
      );
    }
    const { signal } = options;
    if (signal?.aborted) {
      return Promise.reject(new MacNativeError("CANCELLED", "cancelled"));
    }
    let child: HelperProcess;
    try {
      child = start();
    } catch (err) {
      return Promise.reject(err);
    }
    const sendIndicator = replayIndicator && method !== "indicator";
    const sendViewing = replayViewing && method !== "viewing";
    const sendRecording = replayRecording && method !== "recording";
    if (sendIndicator) replayIndicator = false;
    if (sendViewing) replayViewing = false;
    if (sendRecording) replayRecording = false;
    if (sendIndicator) {
      // Sent before this call, so the indicator is back before any action.
      void call("indicator", { state: indicator }).catch(() => undefined);
    }
    if (sendViewing) {
      // Sent before this call, so the "being viewed" state is back too.
      void call("viewing", { state: viewing }).catch(() => undefined);
    }
    if (sendRecording) {
      // Sent before this call, so the recording indicator is back too.
      void call("recording", { state: recording }).catch(() => undefined);
    }
    const id = nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(
          new MacNativeError(
            "HELPER_FAILED",
            `the helper did not answer ${method}`,
          ),
        );
      }, HELPER_LIMITS.callTimeoutMs);
      const onAbort = () => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        try {
          child.write(
            `${JSON.stringify({ id: nextId++, method: "cancel", params: { target: id } })}\n`,
          );
        } catch {
          // The helper is gone; nothing to cancel.
        }
        reject(new MacNativeError("CANCELLED", "cancelled"));
      };
      pending.set(id, {
        resolve: (v) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(v);
        },
        reject: (e) => {
          signal?.removeEventListener("abort", onAbort);
          reject(e);
        },
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      // The app scope travels with the request it holds for (BOFF-18648).
      const sent = options.appScope
        ? { ...params, appScope: { apps: [...options.appScope] } }
        : params;
      try {
        child.write(`${JSON.stringify({ id, method, params: sent })}\n`);
      } catch {
        pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(
          new MacNativeError(
            "HELPER_FAILED",
            "could not reach the macOS desk helper",
          ),
        );
      }
    });
  };

  const none = async (p: Promise<unknown>) => {
    await p;
  };

  return {
    async permissions(options) {
      const raw = await call("permissions", {}, options);
      observeKillEpoch(raw);
      return parsePermissions(raw);
    },
    async requestPermissions(missing: readonly MacPermission[], options) {
      const ask = async (openSettings: boolean) => {
        const raw = await call(
          "requestPermissions",
          { permissions: [...missing], openSettings },
          options,
        );
        observeKillEpoch(raw);
        return parsePermissions(raw);
      };
      const state = await ask(options?.openSettings === true);
      if (options?.openSettings !== true || missing.every((p) => state[p]))
        return state;
      // A repeat request that still finds a permission off. macOS lists an
      // app in a privacy pane only from the first request of a process: after
      // the person removed a stale entry (an updated ad-hoc signed helper),
      // the same helper process can never bring it back. A fresh helper asks
      // again, so the entry is there to turn on in the pane just opened.
      // Only while nothing else is in flight and no recording/pick tap is active:
      // a retired helper fails no call and would strand active subscriptions (H6).
      const child =
        pending.size === 0 && !recordActive && activePickAbort === null
          ? proc
          : null;
      if (!child) return state;
      retired.add(child);
      proc = null;
      child.kill();
      return ask(false);
    },
    async screenshot(options) {
      const result = await call("screenshot", {}, options);
      if (!isRecord(result) || typeof result["pngBase64"] !== "string") {
        throw new MacNativeError(
          "HELPER_FAILED",
          "the helper sent no screenshot",
        );
      }
      if (options?.appScope && result["fullWindowMasking"] !== true) {
        // BOFF-18783: a scoped screenshot captures approved windows whole, so
        // discard it unless the helper confirmed full-window sensitive-field
        // masking across all captured windows.
        throw new MacNativeError(
          "HELPER_FAILED",
          "scoped screenshot lacks verified full-window sensitive-field masking",
        );
      }
      return new Uint8Array(Buffer.from(result["pngBase64"], "base64"));
    },
    async snapshot(options): Promise<MacSnapshot> {
      const result = await call("snapshot", {}, options);
      if (!isRecord(result) || !Array.isArray(result["nodes"])) {
        throw new MacNativeError(
          "HELPER_FAILED",
          "the helper sent a malformed snapshot",
        );
      }
      return {
        app: parseApp(result["app"] ?? null),
        nodes: result["nodes"].map((n) => parseNode(n, 0)),
      };
    },
    click: (target: MacTarget, button, count, options) =>
      none(call("click", { target, button, count }, options)),
    type: (text, target, options?: TypeCallOptions) => {
      let validatedBinding: TypeCallOptions["expectedWindow"];
      if (
        options !== undefined &&
        Object.hasOwn(options, "expectedWindow") &&
        options.expectedWindow !== undefined
      ) {
        const parsed = parseDeskWindowBinding(options.expectedWindow);
        if (!parsed.ok) {
          return Promise.reject(
            new MacNativeError(
              "UNEXPECTED_WINDOW",
              `invalid expectedWindow binding: ${parsed.error}`,
              undefined,
              { reason: "malformed_binding" },
            ),
          );
        }
        validatedBinding = parsed.value;
      }
      return none(
        call(
          "type",
          {
            text,
            ...(target ? { target } : {}),
            ...(validatedBinding !== undefined
              ? { expectedWindow: validatedBinding }
              : {}),
          },
          options,
        ),
      );
    },
    key: (keys, options) => none(call("key", { keys: [...keys] }, options)),
    scroll: (target, dx, dy, options) =>
      none(call("scroll", { dx, dy, ...(target ? { target } : {}) }, options)),
    async focusWindow(app, title, options) {
      const result = parseApp(
        await call(
          "focusWindow",
          { app, ...(title ? { title } : {}) },
          options,
        ),
      );
      if (!result)
        throw new MacNativeError("TARGET_NOT_FOUND", `no window of ${app}`);
      return result;
    },
    async activeApp(options) {
      return parseApp((await call("activeApp", {}, options)) ?? null);
    },
    showIndicator: (state: MacIndicatorState | null) => {
      indicator = state;
      replayIndicator = false;
      return none(call("indicator", { state }));
    },
    showViewing: (state: MacViewingState | null) => {
      viewing = state;
      replayViewing = false;
      return none(call("viewing", { state }));
    },
    showRecording: (state: MacRecordingState | null) => {
      recording = state;
      replayRecording = false;
      return none(call("recording", { state }));
    },
    onRecordInput(listener: (event: DeskProviderRecordInput) => void) {
      if (closed) return () => undefined;
      const wasEmpty = recordListeners.size === 0;
      recordListeners.add(listener);
      if (wasEmpty) {
        const gen = ++recordGen;
        recordActive = true;
        recordAcknowledged = false;
        acknowledgedHelperGen = null;
        const startProc = proc;
        void call("record_start", {})
          .then((res) => {
            const boundChild = startProc ?? proc;
            // Stale completion: only stop if no newer session is active (H6).
            if (recordGen !== gen || recordListeners.size === 0 || closed) {
              if (
                recordListeners.size === 0 &&
                !closed &&
                proc !== null &&
                proc === boundChild
              ) {
                void call("record_stop", {}).catch(() => undefined);
              }
              return;
            }
            const helperGen =
              isRecord(res) &&
              typeof res["generation"] === "number" &&
              Number.isSafeInteger(res["generation"]) &&
              res["generation"] > 0
                ? res["generation"]
                : null;
            if (helperGen === null) {
              // Fail closed if helper did not return a valid session generation (M4).
              recordActive = false;
              recordAcknowledged = false;
              acknowledgedHelperGen = null;
              recordListeners.clear();
              if (proc !== null && !closed) {
                void call("record_stop", {}).catch(() => undefined);
              }
              options.onEvent?.({
                event: "warning",
                message:
                  "could not start native recording: helper omitted recording generation",
              });
              return;
            }
            recordAcknowledged = true;
            acknowledgedHelperGen = helperGen;
          })
          .catch((err: unknown) => {
            // Stale failure from an earlier session is inert and never stops a newer session (H6).
            if (recordGen !== gen) return;
            recordActive = false;
            recordAcknowledged = false;
            acknowledgedHelperGen = null;
            recordListeners.clear();
            if (proc && !closed) {
              void call("record_stop", {}).catch(() => undefined);
            }
            options.onEvent?.({
              event: "warning",
              message:
                `could not start native recording: ${err instanceof Error ? err.message : String(err)}`.slice(
                  0,
                  HELPER_LIMITS.maxWarningChars,
                ),
            });
          });
      }
      let unsubscribed = false;
      return () => {
        if (unsubscribed) return;
        unsubscribed = true;
        const removed = recordListeners.delete(listener);
        if (removed && recordListeners.size === 0) {
          recordGen += 1;
          const wasActive = recordActive;
          recordActive = false;
          recordAcknowledged = false;
          acknowledgedHelperGen = null;
          if (wasActive && proc && !closed) {
            void call("record_stop", {}).catch(() => undefined);
          }
        }
      };
    },
    async pickPoint(
      pickOptions: MacPickPointOptions,
    ): Promise<DeskPickPointResult | null> {
      if (
        closed ||
        pickOptions.signal?.aborted ||
        !Number.isFinite(pickOptions.timeoutMs) ||
        pickOptions.timeoutMs <= 0 ||
        pickOptions.timeoutMs > DESK_V3_LIMITS.pickTimeoutMaxMs
      ) {
        return null;
      }
      if (activePickAbort) {
        activePickAbort.abort();
        activePickAbort = null;
      }
      const controller = new AbortController();
      activePickAbort = controller;
      const onExternalAbort = () => controller.abort();
      pickOptions.signal?.addEventListener("abort", onExternalAbort, {
        once: true,
      });
      const timer = setTimeout(
        () => controller.abort(),
        Math.ceil(pickOptions.timeoutMs),
      );
      try {
        const raw = await call(
          "pick_point",
          {
            timeoutMs: Math.ceil(pickOptions.timeoutMs),
            ...(pickOptions.expectedKillEpoch !== undefined
              ? { expectedKillEpoch: pickOptions.expectedKillEpoch }
              : {}),
          },
          { signal: controller.signal },
        );
        if (raw === null || raw === undefined) return null;
        const parsed = parseDeskPickPointResult(raw);
        return parsed.ok ? parsed.value : null;
      } catch {
        return null;
      } finally {
        clearTimeout(timer);
        pickOptions.signal?.removeEventListener("abort", onExternalAbort);
        if (activePickAbort === controller) activePickAbort = null;
      }
    },
    killEpoch() {
      return lastKillEpoch;
    },
    onLocalKill(listener: () => void) {
      if (closed) return () => undefined;
      localKillListeners.add(listener);
      return () => {
        localKillListeners.delete(listener);
      };
    },
    v3: (method: MacV3Method, params, options) => call(method, params, options),
    async close() {
      if (closed) return;
      closed = true;
      recordGen += 1;
      const wasRecording = recordActive;
      const hadRecordingIndicator = recording !== null;
      recordActive = false;
      recordAcknowledged = false;
      acknowledgedHelperGen = null;
      lastKillEpoch = 0;
      recordListeners.clear();
      localKillListeners.clear();
      recording = null;
      indicator = null;
      viewing = null;
      if (activePickAbort) {
        activePickAbort.abort();
        activePickAbort = null;
      }
      failAll(new MacNativeError("HELPER_FAILED", "the macOS desk is closed"));
      const child = proc;
      proc = null;
      if (!child) return;
      try {
        if (wasRecording) {
          child.write(
            `${JSON.stringify({ id: nextId++, method: "record_stop", params: {} })}\n`,
          );
        }
        if (hadRecordingIndicator) {
          child.write(
            `${JSON.stringify({ id: nextId++, method: "recording", params: { state: null } })}\n`,
          );
        }
        child.write(
          `${JSON.stringify({ id: nextId++, method: "shutdown", params: {} })}\n`,
        );
      } catch {
        // Already gone.
      }
      child.kill();
      await child.exited;
    },
  };
}
