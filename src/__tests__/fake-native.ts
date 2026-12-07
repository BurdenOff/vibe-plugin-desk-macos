/**
 * A stand-in for the Swift helper: records every call, answers like macOS
 * would, and can be told to deny permissions, fail, or hang until aborted.
 */
import {
  type CallOptions,
  type MacAppInfo,
  type MacIndicatorState,
  type MacNativeBridge,
  MacNativeError,
  type MacPermission,
  type MacPermissions,
  type MacSnapshot,
  type MacV3Method,
  type MacViewingState,
  type RequestPermissionsOptions,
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
  closed = false;
  /** The in-memory Mac behind the desk contract v3 methods. */
  readonly desk = new FakeAxDesk();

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

  type(...args: Parameters<MacNativeBridge["type"]>) {
    return this.record("type", args.slice(0, 2), args[2], () => undefined);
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
    await this.record("indicator", [state], undefined, () => undefined);
    this.indicator = state;
  }

  async showViewing(state: MacViewingState | null) {
    await this.record("viewing", [state], undefined, () => undefined);
    this.viewing = state;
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
