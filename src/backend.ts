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
 * Fencing, idempotency, timeouts, consent and the kill switch are the desk
 * meta's (`@vibecontrols/vibe-plugin-desk`), not this backend's.
 */
import type {
  DeskAction,
  DeskActionType,
  DeskBackend,
  DeskBackendResult,
  DeskErrorCode,
} from "@vibecontrols/plugin-sdk/desk";

import {
  type MacAppInfo,
  type MacNativeBridge,
  MacNativeError,
  type MacPermission,
  type MacPermissions,
} from "./native.js";

export const MAC_ACTIONS = [
  "screenshot",
  "snapshot",
  "click",
  "type",
  "key",
  "scroll",
  "focus_window",
] as const satisfies readonly DeskActionType[];

type MacAction = Extract<DeskAction, { type: (typeof MAC_ACTIONS)[number] }>;

/** The macOS permissions each action needs. */
export const REQUIRED_PERMISSIONS: Record<
  MacAction["type"],
  readonly MacPermission[]
> = {
  screenshot: ["screenRecording"],
  snapshot: ["accessibility"],
  click: ["accessibility"],
  type: ["accessibility"],
  key: ["accessibility"],
  scroll: ["accessibility"],
  focus_window: ["accessibility"],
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

const isMacAction = (action: DeskAction): action is MacAction =>
  (MAC_ACTIONS as readonly string[]).includes(action.type);

const fail = (code: DeskErrorCode, message: string): DeskBackendResult => ({
  ok: false,
  error: { code, message },
});

export class MacDeskBackend implements DeskBackend {
  readonly kind = "macos";
  readonly actions: readonly DeskActionType[] = MAC_ACTIONS;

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
    if (!isMacAction(action)) {
      return fail("DESK_OFFLINE", `the macOS desk cannot ${action.type}`);
    }
    const { signal } = context;
    try {
      const missing = await this.missingPermissions(
        REQUIRED_PERMISSIONS[action.type],
        signal,
      );
      if (missing.length) {
        return fail(
          "DESK_OFFLINE",
          permissionMessage(missing[0]!, this.appLabel),
        );
      }
      return await this.run(action, signal);
    } catch (err) {
      return this.failure(err);
    }
  }

  private async run(
    action: MacAction,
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
          return fail("TARGET_NOT_FOUND", err.message);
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
