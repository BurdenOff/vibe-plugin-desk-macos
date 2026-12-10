/**
 * A stand-in for the Swift helper: records every call, answers like macOS
 * would, and can be told to deny permissions, fail, or hang until aborted.
 */
import {
  DESK_V3_LIMITS,
  type DeskPickPointOptions,
  type DeskPickPointResult,
  type DeskProviderRecordInput,
} from "@vibecontrols/plugin-sdk/desk";

import {
  type CallOptions,
  type MacAppInfo,
  type MacIndicatorState,
  type MacNativeBridge,
  MacNativeError,
  type MacPermission,
  type MacPermissions,
  type MacRecordingState,
  type MacSnapshot,
  type MacV3Method,
  type MacViewingState,
  type RequestPermissionsOptions,
  type TypeCallOptions,
} from "../native.js";
import { FakeAxDesk } from "./fake-v3.js";

export const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

export interface FakeOptions {
  permissions?: Partial<MacPermissions>;
  /** Permissions the person grants when macOS prompts. */
  grantOnPrompt?: readonly MacPermission[];
  front?: MacAppInfo | null;
}

export class FakeMacNative implements MacNativeBridge {
  readonly calls: Array<{ method: string; args: unknown[] }> = [];
  readonly prompts: MacPermission[][] = [];
  /** `openSettings` of each prompt, in order. */
  readonly openedSettings: boolean[] = [];
  state: MacPermissions;
  front: MacAppInfo | null;
  /** Next call of this method fails with this error. */
  failNext: { method: string; error: Error } | null = null;
  /** Calls of this method never finish until aborted. */
  hang: string | null = null;
  indicator: MacIndicatorState | null = null;
  viewing: MacViewingState | null = null;
  recording: MacRecordingState | null = null;
  /** Title of the frontmost window for fake `expectedWindow` enforcement. */
  frontWindowTitle: string | undefined = "Start Page";
  /** Simulated screen lock state for fake `expectedWindow` enforcement. */
  screenLocked = false;
  closed = false;
  /** The in-memory Mac behind the desk contract v3 methods. */
  readonly desk = new FakeAxDesk();
  private readonly recordListeners = new Set<
    (event: DeskProviderRecordInput) => void
  >();
  private pendingPick: ((result: DeskPickPointResult | null) => void) | null =
    null;

  get recordListenerCount(): number {
    return this.recordListeners.size;
  }

  get hasPendingPick(): boolean {
    return this.pendingPick !== null;
  }

  emitRecordInput(event: DeskProviderRecordInput): void {
    for (const listener of [...this.recordListeners]) {
      listener(event);
    }
  }

  completePick(result: DeskPickPointResult | null): void {
    const resolve = this.pendingPick;
    this.pendingPick = null;
    resolve?.(result);
  }

  constructor(private readonly options: FakeOptions = {}) {
    this.state = {
      accessibility: options.permissions?.accessibility ?? true,
      screenRecording: options.permissions?.screenRecording ?? true,
    };
    this.front =
      options.front === undefined
        ? { name: "Safari", bundleId: "com.apple.Safari", pid: 42 }
        : options.front;
  }

  /** The app scope each call carried, in order (BOFF-18648). */
  readonly scopes: Array<{ method: string; appScope?: readonly string[] }> = [];

  private async record<T>(
    method: string,
    args: unknown[],
    options: CallOptions | undefined,
    value: () => T,
  ): Promise<T> {
    this.calls.push({ method, args });
    this.scopes.push({
      method,
      ...(options?.appScope ? { appScope: options.appScope } : {}),
    });
    // The fake Mac shows Safari: a scope without it refuses as the helper
    // does for a target outside the approved apps.
    if (
      options?.appScope &&
      !options.appScope.includes("safari") &&
      !options.appScope.includes("com.apple.safari")
    ) {
      throw new MacNativeError(
        "LOCAL_CONSENT_OFF",
        "app 'Safari' is not on the allow list",
      );
    }
    if (this.failNext?.method === method) {
      const { error } = this.failNext;
      this.failNext = null;
      throw error;
    }
    if (this.hang === method) {
      await new Promise<never>((_resolve, reject) => {
        const abort = () =>
          reject(new MacNativeError("CANCELLED", "cancelled"));
        if (options?.signal?.aborted) abort();
        options?.signal?.addEventListener("abort", abort, { once: true });
      });
    }
    return value();
  }

  permissions(options?: CallOptions) {
    return this.record("permissions", [], options, () => ({ ...this.state }));
  }

  requestPermissions(
    missing: readonly MacPermission[],
    options?: RequestPermissionsOptions,
  ) {
    this.prompts.push([...missing]);
    this.openedSettings.push(options?.openSettings === true);
    return this.record("requestPermissions", [missing], options, () => {
      for (const p of missing)
        if (this.options.grantOnPrompt?.includes(p)) this.state[p] = true;
      return { ...this.state };
    });
  }

  screenshot(options?: CallOptions) {
    return this.record("screenshot", [], options, () => PNG);
  }

  snapshot(options?: CallOptions): Promise<MacSnapshot> {
    return this.record("snapshot", [], options, () => ({
      app: this.front,
      nodes: [{ ref: "e1", role: "AXButton", name: "OK" }],
    }));
  }

  click(...args: Parameters<MacNativeBridge["click"]>) {
    return this.record("click", args.slice(0, 3), args[3], () => undefined);
  }

  type(
    text: string,
    target: Parameters<MacNativeBridge["type"]>[1],
    options?: TypeCallOptions,
  ) {
    return this.record("type", [text, target], options, () => {
      const binding = options?.expectedWindow;
      if (binding) {
        if (this.screenLocked || this.desk.locked) {
          throw new MacNativeError(
            "UNEXPECTED_WINDOW",
            "screen is locked or session is not active; refusing to type",
            undefined,
            { reason: "locked" },
          );
        }
        const appCandidates = [this.front?.bundleId, this.front?.name]
          .filter((v): v is string => typeof v === "string" && v.length > 0)
          .map((v) => v.toLowerCase());
        const procCandidates = [this.front?.name]
          .filter((v): v is string => typeof v === "string" && v.length > 0)
          .map((v) => v.toLowerCase());
        const appMatch = appCandidates.includes(binding.app.toLowerCase());
        const procMatch = procCandidates.includes(
          binding.processName.toLowerCase(),
        );
        const titleMatch =
          binding.windowTitle === undefined ||
          this.frontWindowTitle === binding.windowTitle;
        if (!appMatch || !procMatch || !titleMatch) {
          throw new MacNativeError(
            "UNEXPECTED_WINDOW",
            "frontmost window does not match expectedWindow; refusing to type",
            undefined,
            { reason: "window_mismatch" },
          );
        }
      }
      return undefined;
    });
  }

  key(...args: Parameters<MacNativeBridge["key"]>) {
    return this.record("key", args.slice(0, 1), args[1], () => undefined);
  }

  scroll(...args: Parameters<MacNativeBridge["scroll"]>) {
    return this.record("scroll", args.slice(0, 3), args[3], () => undefined);
  }

  focusWindow(app: string, title: string | undefined, options?: CallOptions) {
    return this.record("focusWindow", [app, title], options, () => {
      if (app.toLowerCase() === "missing")
        throw new MacNativeError("TARGET_NOT_FOUND", `no window of ${app}`);
      this.front = { name: app };
      return this.front;
    });
  }

  activeApp(options?: CallOptions) {
    return this.record("activeApp", [], options, () => this.front);
  }

  async showIndicator(state: MacIndicatorState | null) {
    const prev = this.indicator;
    this.indicator = state;
    try {
      await this.record("indicator", [state], undefined, () => undefined);
    } catch (err) {
      this.indicator = prev;
      throw err;
    }
  }

  async showViewing(state: MacViewingState | null) {
    const prev = this.viewing;
    this.viewing = state;
    try {
      await this.record("viewing", [state], undefined, () => undefined);
    } catch (err) {
      this.viewing = prev;
      throw err;
    }
  }

  async showRecording(state: MacRecordingState | null) {
    const prev = this.recording;
    this.recording = state;
    try {
      await this.record("recording", [state], undefined, () => undefined);
    } catch (err) {
      this.recording = prev;
      throw err;
    }
  }

  onRecordInput(listener: (event: DeskProviderRecordInput) => void) {
    const wasEmpty = this.recordListeners.size === 0;
    this.recordListeners.add(listener);
    if (wasEmpty) {
      this.calls.push({ method: "record_start", args: [] });
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const removed = this.recordListeners.delete(listener);
      if (removed && this.recordListeners.size === 0) {
        this.calls.push({ method: "record_stop", args: [] });
      }
    };
  }

  pickPoint(
    options: DeskPickPointOptions,
  ): Promise<DeskPickPointResult | null> {
    this.calls.push({ method: "pick_point", args: [options.timeoutMs] });
    if (
      options.signal?.aborted ||
      !Number.isFinite(options.timeoutMs) ||
      options.timeoutMs <= 0 ||
      options.timeoutMs > DESK_V3_LIMITS.pickTimeoutMaxMs
    ) {
      return Promise.resolve(null);
    }
    if (this.pendingPick) {
      const prev = this.pendingPick;
      this.pendingPick = null;
      prev(null);
    }
    return new Promise<DeskPickPointResult | null>((resolve) => {
      let settled = false;
      const finish = (result: DeskPickPointResult | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (this.pendingPick === finish) this.pendingPick = null;
        resolve(result);
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), options.timeoutMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pendingPick = finish;
    });
  }

  v3(
    method: MacV3Method,
    params: Record<string, unknown>,
    options?: CallOptions,
  ) {
    return this.record(method, [params], options, () =>
      this.desk.call(method, params),
    );
  }

  async close() {
    this.closed = true;
  }
}
