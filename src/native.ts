/**
 * The native layer of the macOS desk: everything that has to call macOS.
 *
 * The backend (`backend.ts`) never calls macOS itself. It talks to a
 * {@link MacNativeBridge}, so the desk logic (permission checks, target
 * resolution, results, cancellation) is tested on any OS against a fake, and
 * the macOS-only code is one small process:
 *
 *   - production: "VibeControls Desk Helper.app", a Swift program shipped in
 *     the package (`native/DeskHelper`), opened through LaunchServices and
 *     driven over JSON lines on a private Unix socket (`helper-launch.ts`,
 *     `helper-bridge.ts`). It uses the Accessibility API (AXUIElement,
 *     CGEvent) for snapshots and input and ScreenCaptureKit for screenshots;
 *   - tests: `FakeMacNative` in `__tests__/fake-native.ts`.
 *
 * Wire protocol (one JSON object per line):
 *
 *   agent  -> helper  { "id": 1, "method": "click", "params": { ... } }
 *   helper -> agent   { "id": 1, "ok": true, "result": { ... } }
 *   helper -> agent   { "id": 1, "ok": false, "error": { "code": "...", "message": "..." } }
 *   agent  -> helper  { "id": 2, "method": "cancel", "params": { "target": 1 } }
 */
import type { DeskTarget } from "@vibecontrols/plugin-sdk/desk";

/** macOS privacy permissions the desk needs (System Settings > Privacy & Security). */
export interface MacPermissions {
  /** Accessibility: snapshots and every kind of input. */
  accessibility: boolean;
  /** Screen Recording: screenshots. */
  screenRecording: boolean;
}

export type MacPermission = keyof MacPermissions;

export interface MacAppInfo {
  name: string;
  /** e.g. "com.apple.Safari". */
  bundleId?: string;
  pid?: number;
}

/** One node of the Accessibility tree, as the helper reports it. */
export interface MacAxNode {
  /** Opaque ref, valid until the next snapshot (e.g. "e12"). */
  ref: string;
  role: string;
  name?: string;
  value?: string;
  /** Secure text fields report no value; the helper never reads them. */
  secure?: boolean;
  children?: MacAxNode[];
}

export interface MacSnapshot {
  app: MacAppInfo | null;
  nodes: MacAxNode[];
}

/** Where an input lands. `ref` comes from the last snapshot. */
export type MacTarget = DeskTarget;

/** The indicator the helper draws while a Steward is in control. */
export interface MacIndicatorState {
  stewardName: string;
  since: string;
}

/** Error codes the helper answers with. */
export type MacNativeErrorCode =
  | "PERMISSION_DENIED"
  | "TARGET_NOT_FOUND"
  | "CANCELLED"
  | "UNSUPPORTED"
  | "HELPER_FAILED";

export class MacNativeError extends Error {
  constructor(
    readonly code: MacNativeErrorCode,
    message: string,
    /** Set with PERMISSION_DENIED: which permission is missing. */
    readonly permission?: MacPermission,
  ) {
    super(message);
    this.name = "MacNativeError";
  }
}

export interface CallOptions {
  signal?: AbortSignal;
}

export interface RequestPermissionsOptions extends CallOptions {
  /**
   * Also open System Settings at the pane of the first missing permission.
   * For a repeat request: macOS shows its own alert only the first time an
   * app asks, so a later request would otherwise show nothing at all.
   */
  openSettings?: boolean;
}

/** Everything the macOS desk asks of macOS. */
export interface MacNativeBridge {
  /** Current permission state. Never prompts. */
  permissions(options?: CallOptions): Promise<MacPermissions>;
  /**
   * Ask macOS to show its permission prompts for the missing permissions
   * (and, with `openSettings`, open System Settings at the right pane).
   * Returns the state after.
   */
  requestPermissions(
    missing: readonly MacPermission[],
    options?: RequestPermissionsOptions,
  ): Promise<MacPermissions>;
  /** PNG of the main display. */
  screenshot(options?: CallOptions): Promise<Uint8Array>;
  snapshot(options?: CallOptions): Promise<MacSnapshot>;
  click(
    target: MacTarget,
    button: "left" | "right",
    count: 1 | 2,
    options?: CallOptions,
  ): Promise<void>;
  type(
    text: string,
    target: MacTarget | undefined,
    options?: CallOptions,
  ): Promise<void>;
  key(keys: readonly string[], options?: CallOptions): Promise<void>;
  scroll(
    target: MacTarget | undefined,
    dx: number,
    dy: number,
    options?: CallOptions,
  ): Promise<void>;
  focusWindow(
    app: string,
    title: string | undefined,
    options?: CallOptions,
  ): Promise<MacAppInfo>;
  activeApp(options?: CallOptions): Promise<MacAppInfo | null>;
  /** Show (state) or hide (null) the "Steward in control" indicator. */
  showIndicator(state: MacIndicatorState | null): Promise<void>;
  close(): Promise<void>;
}
