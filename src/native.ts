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
 *
 * A desk contract v3 error also carries `"detail": { ... }` (for example
 * `{ "matches": 0 }` or `{ "reason": "locked" }`).
 */
import type {
  DeskIndicatorMode,
  DeskPickPointOptions,
  DeskPickPointResult,
  DeskProviderRecordInput,
  DeskRecordingState,
  DeskTarget,
  DeskWindowBinding,
} from "@vibecontrols/plugin-sdk/desk";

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

/** The indicator the helper draws while a Steward or workflow is in control. */
export interface MacIndicatorState {
  stewardId?: string;
  stewardName: string;
  since: string;
  /**
   * Set for a FluidGrids session (BOFF-18662): `stewardName` is then the
   * whole label, "FluidGrids workflow Invoices".
   */
  holderKind?: "workflow";
  /** Optional additive indicator mode (BOFF-19528); defaults to `"control"`. */
  mode?: DeskIndicatorMode;
}

/** On-screen "being recorded" indicator state (BOFF-19528), independent of control and viewing. */
export type MacRecordingState = DeskRecordingState;

/** Holder kind of a live-view viewer (S-16552a, BOFF-19327). */
export type MacViewerKind = "workflow" | "steward" | "person";

/**
 * Who is watching this Mac over the live-view bridge stream (BOFF-19327,
 * DR12); null hides the "being viewed" state. Holder kinds only: never who
 * the viewer is by name.
 */
export interface MacViewingState {
  since: string;
  viewers: readonly MacViewerKind[];
}

/** Error codes the helper answers with. */
export type MacNativeErrorCode =
  | "PERMISSION_DENIED"
  | "TARGET_NOT_FOUND"
  | "CANCELLED"
  | "UNSUPPORTED"
  | "HELPER_FAILED"
  // Desk contract v3 (P2-05m): the codes of the same name in the contract.
  | "DESK_UNAVAILABLE"
  | "UNSUPPORTED_ON_DESK"
  | "TIMEOUT"
  // The app scope's refusal (BOFF-18648): the desk meta audits it.
  | "LOCAL_CONSENT_OFF"
  // Atomic `expectedWindow` mismatch or locked screen on `type` (P2-17c / BOFF-19528).
  | "UNEXPECTED_WINDOW";

export class MacNativeError extends Error {
  constructor(
    readonly code: MacNativeErrorCode,
    message: string,
    /** Set with PERMISSION_DENIED: which permission is missing. */
    readonly permission?: MacPermission,
    /**
     * The helper's `error.detail`, as sent (desk contract v3: `matches`,
     * `candidates`, `reason`). The backend keeps only the known fields.
     */
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MacNativeError";
  }
}

/**
 * The helper methods of desk contract v3 (P2-05m; `V3.swift`). Their
 * parameters and results are read and checked by `v3.ts`.
 */
export const MAC_V3_METHODS = [
  "session",
  "find",
  "get",
  "invoke",
  "setValue",
  "toggle",
  "select",
  "expand",
  "listWindows",
  "openApp",
  "closeApp",
  "windowState",
  "highlight",
  "treeSnapshot",
] as const;

export type MacV3Method = (typeof MAC_V3_METHODS)[number];

export interface CallOptions {
  signal?: AbortSignal;
  /**
   * The desk meta's app scope (BOFF-18648): the approved app names,
   * lower-cased. The helper refuses anything outside them, as
   * LOCAL_CONSENT_OFF "app '<name>' is not on the allow list".
   */
  appScope?: readonly string[];
}

export interface TypeCallOptions extends CallOptions {
  /** Atomic live window binding verified inside the helper immediately before typing. */
  expectedWindow?: DeskWindowBinding;
}

export interface MacPickPointOptions extends DeskPickPointOptions {
  /**
   * Optional helper kill epoch snapshotted at pick preflight start so a local
   * Stop/hotkey fired before `pick_point` reaches the helper prevents arming.
   */
  expectedKillEpoch?: number;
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
    options?: TypeCallOptions,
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
  /** Show (state) or hide (null) the "being viewed" live-view indicator (BOFF-19327, DR12). */
  showViewing(state: MacViewingState | null): Promise<void>;
  /** Show (state) or hide (null) the "being recorded" indicator (BOFF-19528). */
  showRecording(state: MacRecordingState | null): Promise<void>;
  /**
   * Subscribe to native local user input for recording (`record_start` /
   * `record_stop`, BOFF-19528). Filters synthetic events and validates every
   * helper frame via `parseDeskProviderRecordInput`.
   */
  onRecordInput(listener: (event: DeskProviderRecordInput) => void): () => void;
  /**
   * Intercept and swallow the person's next mouse click (`pick_point`,
   * BOFF-19528), returning validated screen coordinates or `null` on cancel,
   * Escape, abort, or timeout.
   */
  pickPoint(options: MacPickPointOptions): Promise<DeskPickPointResult | null>;
  /** Most recent helper kill epoch observed from permissions/kill messages, if supported. */
  killEpoch?(): number | null;
  /**
   * Optional subscription invoked immediately when the local Stop control or
   * kill-switch hotkey fires on the Mac, so in-flight preflight work (such as
   * `pickPoint` permission checks) aborts immediately without arming a tap.
   */
  onLocalKill?(listener: () => void): () => void;
  /**
   * One desk contract v3 call (P2-05m). Resolves with the helper's result,
   * unchecked: `v3.ts` reads it. Rejects with a {@link MacNativeError}.
   */
  v3(
    method: MacV3Method,
    params: Record<string, unknown>,
    options?: CallOptions,
  ): Promise<unknown>;
  close(): Promise<void>;
}
