/**
 * {@link MacNativeBridge} over the Swift helper process (JSON lines on
 * stdin/stdout, protocol in `native.ts`).
 *
 * The helper starts on the first call and is restarted after it exits. A
 * helper that keeps crashing (three exits within ten seconds) is not
 * restarted again until the plugin restarts, and every call fails with
 * HELPER_FAILED. A cancelled call is answered at once; the helper is told to
 * stop the work (`cancel`) and its late answer is ignored.
 */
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
  type MacSnapshot,
  type MacTarget,
} from "./native.js";

/** A running helper, as {@link createHelperBridge} sees it. */
export interface HelperProcess {
  write(line: string): void;
  /** stdout split into lines. Ends when the process exits. */
  lines: AsyncIterable<string>;
  kill(): void;
  exited: Promise<unknown>;
}

export type SpawnHelper = () => HelperProcess;

/** Unsolicited lines from the helper (no `id`). */
export type HelperEvent = { event: "kill"; source: "menu" | "hotkey" };

export interface HelperBridgeOptions {
  now?: () => number;
  /** The person pressed "Stop Steward" in the menu bar or the hotkey. */
  onEvent?: (event: HelperEvent) => void;
}

export const HELPER_LIMITS = {
  /** Longest wait for one helper call. The desk guard's timeout is shorter. */
  callTimeoutMs: 130_000,
  /** Exits within {@link crashWindowMs} after which the helper is given up. */
  maxCrashes: 3,
  crashWindowMs: 10_000,
} as const;

const ERROR_CODES: ReadonlySet<MacNativeErrorCode> = new Set([
  "PERMISSION_DENIED",
  "TARGET_NOT_FOUND",
  "CANCELLED",
  "UNSUPPORTED",
  "HELPER_FAILED",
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
  return new MacNativeError(code, message, permission);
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
  if (msg["event"] !== "kill") return null;
  return {
    event: "kill",
    source: msg["source"] === "hotkey" ? "hotkey" : "menu",
  };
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
  let givenUp = false;
  let closed = false;

  const failAll = (err: MacNativeError) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.reject(err);
    }
  };

  const onLine = (line: string) => {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // Not protocol output (a stray log line): ignore it.
    }
    if (!isRecord(msg)) return;
    if (typeof msg["id"] !== "number") {
      const event = parseEvent(msg);
      if (event) options.onEvent?.(event);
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
        "the macOS desk helper keeps crashing; restart the agent to try again",
      );
    }
    const child = spawn();
    proc = child;
    void (async () => {
      try {
        for await (const line of child.lines) onLine(line);
      } catch {
        // The stream broke; the exit handler below cleans up.
      }
    })();
    void child.exited.then(() => {
      if (proc === child) proc = null;
      failAll(
        new MacNativeError("HELPER_FAILED", "the macOS desk helper exited"),
      );
      if (closed) return;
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
      try {
        child.write(`${JSON.stringify({ id, method, params })}\n`);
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
      return parsePermissions(await call("permissions", {}, options));
    },
    async requestPermissions(missing: readonly MacPermission[], options) {
      return parsePermissions(
        await call(
          "requestPermissions",
          { permissions: [...missing] },
          options,
        ),
      );
    },
    async screenshot(options) {
      const result = await call("screenshot", {}, options);
      if (!isRecord(result) || typeof result["pngBase64"] !== "string") {
        throw new MacNativeError(
          "HELPER_FAILED",
          "the helper sent no screenshot",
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
    type: (text, target, options) =>
      none(call("type", { text, ...(target ? { target } : {}) }, options)),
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
    showIndicator: (state: MacIndicatorState | null) =>
      none(call("indicator", { state })),
    async close() {
      if (closed) return;
      closed = true;
      failAll(new MacNativeError("HELPER_FAILED", "the macOS desk is closed"));
      const child = proc;
      proc = null;
      if (!child) return;
      try {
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

/** Split a byte stream into lines. */
export async function* splitLines(
  stream: AsyncIterable<Uint8Array>,
): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) yield line;
      nl = buffer.indexOf("\n");
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield rest;
}

/** Run the helper binary with Bun. */
export function spawnHelperBinary(path: string): SpawnHelper {
  return () => {
    const child = Bun.spawn([path], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    return {
      write: (line) => {
        child.stdin.write(line);
        void child.stdin.flush();
      },
      lines: splitLines(child.stdout),
      kill: () => child.kill(),
      exited: child.exited,
    };
  };
}
