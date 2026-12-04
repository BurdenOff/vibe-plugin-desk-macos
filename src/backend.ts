/**
 * The macOS `DeskBackend` (BOFF-16565): the person's own Mac behind the
 * common desk API.
 *
 * Every macOS call goes through a {@link MacNativeBridge} (the Swift helper
 * in production). This file holds the desk logic around it:
 *
 *   - permissions: each action needs Accessibility (snapshot and input) or
 *     Screen Recording (screenshot). A missing permission is asked for once
 *     (macOS shows its own prompt and the helper opens the right System
 *     Settings pane), and the action fails with a message that says exactly
 *     what to turn on and where;
 *   - actions: screenshot, snapshot, click, type, key, scroll, focus_window.
 *     Shell and file actions are not offered on a person's own Mac;
 *   - results: native failures map to desk error codes; nothing is thrown;
 *   - own-machine safety hooks for the desk meta (BOFF-16567): `activeApp`
 *     for the app allow list and `showIndicator` for the "Steward in
 *     control" indicator, drawn by the helper as a menu bar item and a
 *     border around the screen.
 *
 * Desk contract v3 (P2-05m, `v3.ts`): `capabilities()` reports the v3
 * actions, the `ref`, `point`, `window` and `selector` targets and the `ax`
 * selector platform; `sessions()` reports the Aqua session, locked or not.
 * The v3 actions need Accessibility and are refused `DESK_UNAVAILABLE` while
 * the screen is locked; the version 2 actions keep their behaviour. A target
 * that finds nothing carries `error.detail.matches = 0` (the guard removes
 * `detail` for version 2 callers).
 *
 * The backend does not set `enforcesAppScope` (BOFF-18156): the desk meta
 * never passes it an app scope, and on a person's own Mac under a Steward's
 * app list the meta runs only the actions whose input goes to the app in
 * front.
 *
 * Fencing, idempotency, timeouts, consent and the kill switch are the desk
 * meta's (`@vibecontrols/vibe-plugin-desk`), not this backend's.
 */
import type {
  DeskAction,
  DeskActionType,
  DeskBackend,
  DeskBackendResult,
  DeskErrorCode,
  DeskProviderCapabilities,
  DeskSession,
} from "@vibecontrols/plugin-sdk/desk";

import {
  type MacAppInfo,
  type MacNativeBridge,
  MacNativeError,
  type MacPermission,
  type MacPermissions,
} from "./native.js";
import {
  hasSnapshotOptions,
  isMacV3Action,
  MAC_SELECTOR_PLATFORMS,
  MAC_TARGET_KINDS,
  MAC_V3_ACTIONS,
  readErrorDetail,
  readSession,
  runV3,
} from "./v3.js";

/** The version 2 actions, unchanged since BOFF-16565. */
export const MAC_V2_ACTIONS = [
  "screenshot",
  "snapshot",
  "click",
  "type",
  "key",
  "scroll",
  "focus_window",
] as const satisfies readonly DeskActionType[];

/** Every action this desk runs: version 2, then desk contract v3 (P2-05m). */
export const MAC_ACTIONS = [
  ...MAC_V2_ACTIONS,
  ...MAC_V3_ACTIONS,
] as const satisfies readonly DeskActionType[];

type MacV2Action = Extract<
  DeskAction,
  { type: (typeof MAC_V2_ACTIONS)[number] }
>;

/** The macOS permissions each action needs. */
export const REQUIRED_PERMISSIONS: Record<
  (typeof MAC_ACTIONS)[number],
  readonly MacPermission[]
> = {
  screenshot: ["screenRecording"],
  snapshot: ["accessibility"],
  click: ["accessibility"],
  type: ["accessibility"],
  key: ["accessibility"],
  scroll: ["accessibility"],
  focus_window: ["accessibility"],
  find: ["accessibility"],
  get: ["accessibility"],
  invoke: ["accessibility"],
  set_value: ["accessibility"],
  toggle: ["accessibility"],
  select: ["accessibility"],
  expand: ["accessibility"],
  list_windows: ["accessibility"],
  open_app: ["accessibility"],
  close_app: ["accessibility"],
  window_state: ["accessibility"],
  highlight: ["accessibility"],
};

const SETTINGS_PANE: Record<MacPermission, string> = {
  accessibility: "Accessibility",
  screenRecording:
    "Screen Recording (Screen & System Audio Recording on macOS 15 and later)",
};

/** The message a person sees when a permission is missing. */
export function permissionMessage(
  permission: MacPermission,
  appLabel: string,
): string {
  return (
    `macOS has not given ${appLabel} ${permission === "accessibility" ? "Accessibility" : "Screen Recording"} access, ` +
    `so a Steward cannot ${permission === "accessibility" ? "read or control apps" : "see the screen"} on this Mac. ` +
    `Open System Settings > Privacy & Security > ${SETTINGS_PANE[permission]}, turn on ${appLabel}, then try again. ` +
    `If ${appLabel} is already on there, the helper was updated and macOS still holds the old build's permission: ` +
    `select ${appLabel}, remove it with the minus button, then try again and allow it.` +
    (permission === "screenRecording"
      ? ` If macOS offers to quit and reopen ${appLabel}, choose Quit & Reopen: the desk starts it again on the next action.`
      : "")
  );
}

export interface MacDeskOptions {
  /** How long a permission check is trusted. Permissions can change at any time. */
  permissionTtlMs?: number;
  /** The app the person must allow, as System Settings lists it. */
  appLabel?: string;
  /**
   * The least time between two macOS prompts for one permission. A person who
   * removed a stale entry in System Settings gets a fresh prompt on a later
   * action, but a Steward retrying in a loop cannot stack up alerts.
   */
  repromptAfterMs?: number;
  now?: () => number;
  onWarn?: (message: string) => void;
}

const isMacV2Action = (action: DeskAction): action is MacV2Action =>
  (MAC_V2_ACTIONS as readonly string[]).includes(action.type);

const fail = (
  code: DeskErrorCode,
  message: string,
  detail?: Record<string, unknown>,
): DeskBackendResult => ({
  ok: false,
  error: { code, message, ...(detail ? { detail } : {}) },
});

export class MacDeskBackend implements DeskBackend {
  readonly kind = "macos";
  readonly actions: readonly DeskActionType[] = MAC_ACTIONS;

  /** Desk contract v3: what this provider resolves (section 6). */
  capabilities(): DeskProviderCapabilities {
    return {
      actions: [...MAC_ACTIONS],
      targetKinds: [...MAC_TARGET_KINDS],
      selectorPlatforms: [...MAC_SELECTOR_PLATFORMS],
    };
  }

  /**
   * Desk contract v3 section 9: the one Aqua session this desk drives (the
   * desk meta adds `busy`). Never prompts for a permission; the missing ones
   * are listed. Throws when the helper cannot answer.
   */
  async sessions(signal?: AbortSignal): Promise<DeskSession[]> {
    return [
      readSession(
        await this.native.v3("session", {}, signal ? { signal } : {}),
      ),
    ];
  }

  private cached: { at: number; value: MacPermissions } | null = null;
  // When each permission was last prompted for. Within `repromptAfterMs` the
  // person is pointed at System Settings instead of being prompted again.
  private readonly prompted = new Map<MacPermission, number>();
  private readonly repromptAfterMs: number;
  private readonly ttlMs: number;
  private readonly appLabel: string;
  private readonly now: () => number;

  constructor(
    private readonly native: MacNativeBridge,
    private readonly options: MacDeskOptions = {},
  ) {
    this.ttlMs = options.permissionTtlMs ?? 5_000;
    this.appLabel = options.appLabel ?? "VibeControls Desk Helper";
    this.repromptAfterMs = options.repromptAfterMs ?? 120_000;
    this.now = options.now ?? Date.now;
  }

  /** Permission state, from cache when fresh. */
  async permissions(signal?: AbortSignal): Promise<MacPermissions> {
    if (this.cached && this.now() - this.cached.at < this.ttlMs)
      return this.cached.value;
    const value = await this.native.permissions({ signal });
    this.cached = { at: this.now(), value };
    return value;
  }

  /**
   * The permissions still missing for `needed`, after asking macOS for each
   * one that was never asked for.
   */
  async missingPermissions(
    needed: readonly MacPermission[],
    signal?: AbortSignal,
  ): Promise<MacPermission[]> {
    let state = await this.permissions(signal);
    let missing = needed.filter((p) => !state[p]);
    const at = this.now();
    const toPrompt = missing.filter((p) => {
      const last = this.prompted.get(p);
      return last === undefined || at - last >= this.repromptAfterMs;
    });
    if (toPrompt.length) {
      // macOS shows its own alert only the first time an app asks; a repeat
      // request opens System Settings at the pane instead.
      const openSettings = toPrompt.some((p) => this.prompted.has(p));
      for (const p of toPrompt) this.prompted.set(p, at);
      state = await this.native.requestPermissions(toPrompt, {
        signal,
        openSettings,
      });
      this.cached = { at: this.now(), value: state };
      missing = needed.filter((p) => !state[p]);
    }
    return missing;
  }

  async act(
    action: DeskAction,
    context: Parameters<DeskBackend["act"]>[1],
  ): Promise<DeskBackendResult> {
    const { signal } = context;
    let needed: readonly MacPermission[];
    let job: () => Promise<DeskBackendResult>;
    if (isMacV3Action(action)) {
      needed = REQUIRED_PERMISSIONS[action.type];
      job = () => runV3(this.native, action, signal);
    } else if (hasSnapshotOptions(action)) {
      needed = REQUIRED_PERMISSIONS.snapshot;
      job = () => runV3(this.native, action, signal);
    } else if (isMacV2Action(action)) {
      needed = REQUIRED_PERMISSIONS[action.type];
      job = () => this.run(action, signal);
    } else {
      return fail("DESK_OFFLINE", `the macOS desk cannot ${action.type}`);
    }
    try {
      const missing = await this.missingPermissions(needed, signal);
      if (missing.length) {
        return fail(
          "DESK_OFFLINE",
          permissionMessage(missing[0]!, this.appLabel),
        );
      }
      return await job();
    } catch (err) {
      return this.failure(err);
    }
  }

  private async run(
    action: MacV2Action,
    signal: AbortSignal,
  ): Promise<DeskBackendResult> {
    const opts = { signal };
    switch (action.type) {
      case "screenshot":
        return { ok: true, screenshotPng: await this.native.screenshot(opts) };
      case "snapshot": {
        const snapshot = await this.native.snapshot(opts);
        return {
          ok: true,
          snapshot,
          ...(snapshot.app ? { text: snapshot.app.name } : {}),
        };
      }
      case "click":
        await this.native.click(
          action.target,
          action.button ?? "left",
          action.count ?? 1,
          opts,
        );
        return { ok: true };
      case "type":
        await this.native.type(action.text, action.target, opts);
        return { ok: true };
      case "key":
        await this.native.key(action.keys, opts);
        return { ok: true };
      case "scroll":
        await this.native.scroll(action.target, action.dx, action.dy, opts);
        return { ok: true };
      case "focus_window": {
        const app = await this.native.focusWindow(
          action.app,
          action.title,
          opts,
        );
        return { ok: true, text: app.name };
      }
    }
  }

  private failure(err: unknown): DeskBackendResult {
    if (err instanceof MacNativeError) {
      switch (err.code) {
        case "TARGET_NOT_FOUND":
          return fail(
            "TARGET_NOT_FOUND",
            err.message,
            readErrorDetail(err.detail) ?? { matches: 0 },
          );
        case "DESK_UNAVAILABLE":
          return fail(
            "DESK_UNAVAILABLE",
            err.message,
            readErrorDetail(err.detail),
          );
        case "UNSUPPORTED_ON_DESK":
          return fail("UNSUPPORTED_ON_DESK", err.message);
        case "TIMEOUT":
          return fail("TIMEOUT", err.message);
        case "CANCELLED":
          return fail("TIMEOUT", "the action was cancelled");
        case "PERMISSION_DENIED":
          // Revoked since the last check: forget the cached state.
          this.cached = null;
          return fail(
            "DESK_OFFLINE",
            err.permission
              ? permissionMessage(err.permission, this.appLabel)
              : err.message,
          );
        default:
          return fail("DESK_OFFLINE", err.message);
      }
    }
    return fail(
      "DESK_OFFLINE",
      err instanceof Error ? err.message : "the macOS desk failed",
    );
  }

  /** The app in front, for the desk meta's app allow list. */
  async activeApp(signal: AbortSignal): Promise<MacAppInfo | null> {
    const missing = await this.missingPermissions(["accessibility"], signal);
    if (missing.length) {
      throw new MacNativeError(
        "PERMISSION_DENIED",
        permissionMessage("accessibility", this.appLabel),
      );
    }
    const app = await this.native.activeApp({ signal });
    return app
      ? { name: app.name, ...(app.bundleId ? { bundleId: app.bundleId } : {}) }
      : null;
  }

  /** Show or hide the "Steward in control" indicator. Never throws. */
  showIndicator(state: { stewardName: string; since: string } | null): void {
    this.native
      .showIndicator(
        state ? { stewardName: state.stewardName, since: state.since } : null,
      )
      .catch((err: unknown) => {
        this.options.onWarn?.(
          `could not update the Steward indicator: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  close(): Promise<void> {
    return this.native.close();
  }
}
