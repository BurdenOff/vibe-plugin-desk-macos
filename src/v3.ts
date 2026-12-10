/**
 * Desk contract v3 on the macOS desk (P2-05m, BOFF-18582; fluidgrids-specs
 * `product/specs/rpa/contracts/desk-contract-v3.md`).
 *
 * The Swift helper does the macOS work (`native/DeskHelper/.../V3.swift`);
 * this file sends it the v3 actions and reads its answers. Nothing the
 * helper sends is trusted as is: every result is checked field by field and
 * rebuilt in the contract's shape, and a malformed answer fails the action
 * (`DESK_OFFLINE`, "the helper sent ...") instead of reaching the caller.
 *
 * What the macOS desk resolves (`capabilities()`):
 *
 *   - targets `ref`, `point`, `window` and `selector`; image and text targets
 *     are refused by the SDK guard before this file is reached;
 *   - selectors on the `ax` platform: `app` is a bundle id or an app name,
 *     `window` matches the title (exactly, or with `*` and `?`), the window
 *     subrole (`class`) and the process name; each path node matches the AX
 *     role, the name (title, else description, else a static text's text),
 *     `automationId` (AXIdentifier) and `className` (AXSubrole), exactly.
 *
 * Bounds are in screen points, the coordinate space of point targets (the
 * session reports the backing scale).
 */
import {
  DESK_V3_LIMITS,
  type DeskAction,
  type DeskActionType,
  type DeskBackendResult,
  type DeskBounds,
  type DeskGetValue,
  type DeskMatch,
  type DeskSelectorNode,
  type DeskSelectorPlatform,
  type DeskSelectorTarget,
  type DeskSession,
  type DeskSnapshotAction,
  type DeskTarget,
  type DeskTargetKind,
  type DeskTreeNode,
  type DeskTreeSnapshot,
  type DeskWindow,
  type DeskWindowState,
  parseDeskMatchWindow,
} from "@vibecontrols/plugin-sdk/desk";

import {
  type MacNativeBridge,
  MacNativeError,
  type MacPermissions,
  type MacV3Method,
} from "./native.js";

/** The v3 actions the macOS desk runs, in `DESK_ACTION_TYPES` order. */
export const MAC_V3_ACTIONS = [
  "find",
  "get",
  "invoke",
  "set_value",
  "toggle",
  "select",
  "expand",
  "list_windows",
  "open_app",
  "close_app",
  "window_state",
  "highlight",
] as const satisfies readonly DeskActionType[];

export type MacV3Action = Extract<
  DeskAction,
  { type: (typeof MAC_V3_ACTIONS)[number] }
>;

export const MAC_TARGET_KINDS = [
  "ref",
  "point",
  "window",
  "selector",
] as const satisfies readonly DeskTargetKind[];

export const MAC_SELECTOR_PLATFORMS = [
  "ax",
] as const satisfies readonly DeskSelectorPlatform[];

/** Mirrors the limits in V3.swift. */
export const MAC_V3_LIMITS = {
  maxCandidates: 5,
  maxWindows: DESK_V3_LIMITS.listWindowsMax,
  maxFind: DESK_V3_LIMITS.findMax,
  maxTreeNodes: DESK_V3_LIMITS.snapshotNodesMax,
  maxTreeDepth: DESK_V3_LIMITS.snapshotDepthMax,
  /** Longest text kept from the helper (values, names, titles). */
  maxText: 2_000,
  /** Longest `detail.reason` kept. */
  maxReason: 64,
} as const;

export const isMacV3Action = (action: DeskAction): action is MacV3Action =>
  (MAC_V3_ACTIONS as readonly string[]).includes(action.type);

/** A `snapshot` with any v3 option answers the desk-tree-v1 format. */
export function hasSnapshotOptions(
  action: DeskAction,
): action is DeskSnapshotAction {
  return (
    action.type === "snapshot" &&
    (action.scope !== undefined ||
      action.depth !== undefined ||
      action.attributes !== undefined ||
      action.maxNodes !== undefined)
  );
}

// ---------------------------------------------------------------------------
// Reading the helper's answers

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value);

const malformed = (what: string): MacNativeError =>
  new MacNativeError("HELPER_FAILED", `the helper sent a malformed ${what}`);

const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value.slice(0, MAC_V3_LIMITS.maxText) : undefined;

/** `{x, y, w, h}` from the helper, or null when it is not one. */
export function readBounds(value: unknown): DeskBounds | null {
  if (!isRecord(value)) return null;
  const { x, y, w, h } = value;
  return isInt(x) && isInt(y) && isInt(w) && isInt(h) ? { x, y, w, h } : null;
}

const WINDOW_STATES: readonly DeskWindowState[] = [
  "normal",
  "minimized",
  "maximized",
];

const isWindowState = (value: unknown): value is DeskWindowState =>
  WINDOW_STATES.some((state) => state === value);

/** One window from the helper as a DeskWindow, or null when malformed. */
export function readWindow(value: unknown): DeskWindow | null {
  if (!isRecord(value)) return null;
  const bounds = readBounds(value["bounds"]);
  const { app, title, state, focused, pid, processName } = value;
  if (
    typeof app !== "string" ||
    typeof title !== "string" ||
    bounds === null ||
    !isWindowState(state)
  ) {
    return null;
  }
  return {
    app,
    title: title.slice(0, DESK_V3_LIMITS.nameChars),
    ...(typeof processName === "string"
      ? { processName: processName.slice(0, 256) }
      : {}),
    ...(isInt(pid) && pid > 0 ? { pid } : {}),
    bounds,
    state,
    focused: focused === true,
  };
}

function readWindows(value: unknown): DeskWindow[] {
  if (!isRecord(value) || !Array.isArray(value["windows"]))
    throw malformed("window list");
  const windows: DeskWindow[] = [];
  for (const item of value["windows"].slice(0, MAC_V3_LIMITS.maxWindows)) {
    const window = readWindow(item);
    if (!window) throw malformed("window");
    windows.push(window);
  }
  return windows;
}

const SELECTOR_NODE_KEYS = ["name", "automationId", "className"] as const;

/** A selector the helper built for a match, or undefined when malformed. */
export function readSelector(value: unknown): DeskSelectorTarget | undefined {
  if (!isRecord(value) || value["platform"] !== "ax") return undefined;
  const path = value["path"];
  if (
    !Array.isArray(path) ||
    path.length < DESK_V3_LIMITS.selectorPathMin ||
    path.length > DESK_V3_LIMITS.selectorPathMax
  ) {
    return undefined;
  }
  const nodes: DeskSelectorNode[] = [];
  for (const item of path) {
    if (!isRecord(item) || typeof item["role"] !== "string") return undefined;
    const node: DeskSelectorNode = { role: item["role"] };
    for (const key of SELECTOR_NODE_KEYS) {
      const v = item[key];
      if (typeof v === "string" && v.length <= DESK_V3_LIMITS.selectorString)
        node[key] = v;
    }
    const index = item["index"];
    if (isInt(index) && index >= 0 && index <= DESK_V3_LIMITS.selectorIndexMax)
      node.index = index;
    nodes.push(node);
  }
  const selector: DeskSelectorTarget = {
    by: "selector",
    platform: "ax",
    path: nodes,
  };
  if (typeof value["app"] === "string" && value["app"])
    selector.app = value["app"];
  const window = value["window"];
  if (isRecord(window) && typeof window["title"] === "string")
    selector.window = { title: window["title"] };
  return selector;
}

/** One element match from the helper, or null when malformed. */
export function readMatch(value: unknown): DeskMatch | null {
  if (!isRecord(value)) return null;
  const bounds = readBounds(value["bounds"]);
  const { ref, role, name, automationId, className, enabled, visible } = value;
  if (typeof ref !== "string" || typeof role !== "string" || bounds === null)
    return null;
  const selector = readSelector(value["selector"]);
  let window: DeskMatch["window"];
  if (value["window"] !== undefined) {
    const parsedWindow = parseDeskMatchWindow(value["window"]);
    if (!parsedWindow.ok) return null;
    if (Object.keys(parsedWindow.value).length > 0) window = parsedWindow.value;
  }
  return {
    ref,
    role,
    ...(typeof name === "string"
      ? { name: name.slice(0, MAC_V3_LIMITS.maxText) }
      : {}),
    ...(typeof automationId === "string" ? { automationId } : {}),
    ...(typeof className === "string" ? { className } : {}),
    // The helper never sends a secure field's value.
    ...(typeof value["value"] === "string"
      ? { value: value["value"].slice(0, MAC_V3_LIMITS.maxText) }
      : {}),
    enabled: enabled !== false,
    visible: visible === true,
    bounds,
    ...(selector ? { selector } : {}),
    ...(window ? { window } : {}),
  };
}

function readMatches(value: unknown, max: number): DeskMatch[] {
  if (!Array.isArray(value)) throw malformed("match list");
  const matches: DeskMatch[] = [];
  for (const item of value.slice(0, max)) {
    const match = readMatch(item);
    if (!match) throw malformed("match");
    matches.push(match);
  }
  return matches;
}

/** A desk-tree-v1 node with the attributes asked for, when there are any. */
export type MacTreeNode = DeskTreeNode & {
  attributes?: Record<string, string>;
};

function readStringMap(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isRecord(value)) return out;
  for (const [key, v] of Object.entries(value)) {
    if (typeof v === "string") out[key] = v.slice(0, MAC_V3_LIMITS.maxText);
  }
  return out;
}

/** The desk-tree-v1 snapshot from the helper. */
export function readTree(value: unknown): DeskTreeSnapshot {
  if (!isRecord(value) || value["format"] !== "desk-tree-v1")
    throw malformed("tree snapshot");
  const raw = value["nodes"];
  if (!Array.isArray(raw)) throw malformed("tree snapshot");
  const nodes: MacTreeNode[] = [];
  for (const item of raw.slice(0, MAC_V3_LIMITS.maxTreeNodes)) {
    const match = readMatch(item);
    if (!match || !isRecord(item)) throw malformed("tree node");
    const depth = item["depth"];
    if (!isInt(depth) || depth < 0 || depth > MAC_V3_LIMITS.maxTreeDepth)
      throw malformed("tree node");
    const parentRef = item["parentRef"];
    const node: MacTreeNode = {
      ...match,
      depth,
      ...(typeof parentRef === "string" ? { parentRef } : {}),
    };
    if (item["attributes"] !== undefined)
      node.attributes = readStringMap(item["attributes"]);
    nodes.push(node);
  }
  const window =
    value["window"] === undefined ? undefined : readWindow(value["window"]);
  if (window === null) throw malformed("tree window");
  return {
    format: "desk-tree-v1",
    nodes,
    truncated: value["truncated"] === true || raw.length > nodes.length,
    ...(window ? { window } : {}),
  };
}

/** A `get` value from the helper, or undefined when it is not a DeskGetValue. */
export function readGetValue(value: unknown): DeskGetValue | undefined {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return text(value);
  if (typeof value === "number")
    return Number.isFinite(value) ? value : undefined;
  const bounds = readBounds(value);
  if (bounds) return bounds;
  if (!isRecord(value)) return undefined;
  return readStringMap(value);
}

/**
 * The parts of a helper's `error.detail` the contract knows: `matches`, up
 * to five `candidates` and `reason`. Anything else is dropped.
 */
export function readErrorDetail(
  detail: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!detail) return undefined;
  const out: Record<string, unknown> = {};
  const { matches, reason, candidates } = detail;
  if (isInt(matches) && matches >= 0) out["matches"] = matches;
  if (typeof reason === "string" && reason)
    out["reason"] = reason.slice(0, MAC_V3_LIMITS.maxReason);
  if (Array.isArray(candidates)) {
    const read = candidates
      .slice(0, MAC_V3_LIMITS.maxCandidates)
      .map(readMatch)
      .filter((m): m is DeskMatch => m !== null);
    if (read.length) out["candidates"] = read;
  }
  return Object.keys(out).length ? out : undefined;
}

// ---------------------------------------------------------------------------
// Sessions (contract section 9)

const PERMISSION_NAMES: Record<keyof MacPermissions, string> = {
  accessibility: "accessibility",
  screenRecording: "screenRecording",
};

/** The one Aqua session this desk drives, from the helper's `session` answer. */
export function readSession(value: unknown): DeskSession {
  if (!isRecord(value)) throw malformed("session");
  const positive = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
  const permissions = isRecord(value["permissions"])
    ? value["permissions"]
    : {};
  const missing = (Object.keys(PERMISSION_NAMES) as Array<keyof MacPermissions>)
    .filter((p) => permissions[p] !== true)
    .map((p) => PERMISSION_NAMES[p]);
  const user = value["user"];
  return {
    sessionKey: "default",
    kind: "aqua",
    ...(typeof user === "string" && user ? { user: user.slice(0, 256) } : {}),
    interactive: value["present"] === true && value["onConsole"] !== false,
    locked: value["locked"] === true,
    width: Math.round(positive(value["width"], 0)),
    height: Math.round(positive(value["height"], 0)),
    scale: positive(value["scale"], 1),
    busy: null,
    missingPermissions: missing,
  };
}

// ---------------------------------------------------------------------------
// Sending actions

/** The helper's form of a target: only the fields the contract defines. */
export function targetArg(target: DeskTarget): Json {
  switch (target.by) {
    case "ref":
      return { by: "ref", ref: target.ref };
    case "point":
      return { by: "point", x: target.x, y: target.y };
    case "window":
      return target.title === undefined
        ? { by: "window", app: target.app }
        : { by: "window", app: target.app, title: target.title };
    case "selector": {
      const window = target.window
        ? {
            ...(target.window.title !== undefined
              ? { title: target.window.title }
              : {}),
            ...(target.window.titleMatch !== undefined
              ? { titleMatch: target.window.titleMatch }
              : {}),
            ...(target.window.class !== undefined
              ? { class: target.window.class }
              : {}),
            ...(target.window.processName !== undefined
              ? { processName: target.window.processName }
              : {}),
          }
        : undefined;
      return {
        by: "selector",
        platform: target.platform,
        ...(target.app !== undefined ? { app: target.app } : {}),
        ...(window ? { window } : {}),
        path: target.path.map((node) => ({
          role: node.role,
          ...(node.name !== undefined ? { name: node.name } : {}),
          ...(node.automationId !== undefined
            ? { automationId: node.automationId }
            : {}),
          ...(node.className !== undefined
            ? { className: node.className }
            : {}),
          ...(node.index !== undefined ? { index: node.index } : {}),
        })),
      };
    }
    default:
      // Image and text targets never get here (capabilities() leaves them
      // out); the helper refuses anything else with UNSUPPORTED_ON_DESK.
      return { by: target.by };
  }
}

const callHelper = (
  native: MacNativeBridge,
  method: MacV3Method,
  params: Json,
  signal: AbortSignal,
  appScope?: readonly string[],
): Promise<unknown> =>
  native.v3(method, params, appScope ? { signal, appScope } : { signal });

/**
 * Run one v3 action (or a snapshot with options) on the helper and read the
 * answer. Throws {@link MacNativeError}; the backend maps it.
 */
export async function runV3(
  native: MacNativeBridge,
  action: MacV3Action | DeskSnapshotAction,
  signal: AbortSignal,
  appScope?: readonly string[],
): Promise<DeskBackendResult> {
  const call = (
    nativeBridge: MacNativeBridge,
    method: MacV3Method,
    params: Json,
    abort: AbortSignal,
  ): Promise<unknown> =>
    callHelper(nativeBridge, method, params, abort, appScope);
  switch (action.type) {
    case "snapshot": {
      const scope = action.scope;
      const params: Json = {
        ...(scope === undefined
          ? {}
          : "target" in scope
            ? { scope: { target: targetArg(scope.target) } }
            : {
                scope: {
                  ...(scope.app !== undefined ? { app: scope.app } : {}),
                  ...(scope.title !== undefined ? { title: scope.title } : {}),
                },
              }),
        ...(action.depth !== undefined ? { depth: action.depth } : {}),
        ...(action.attributes !== undefined
          ? { attributes: [...action.attributes] }
          : {}),
        ...(action.maxNodes !== undefined ? { maxNodes: action.maxNodes } : {}),
      };
      const snapshot = readTree(
        await call(native, "treeSnapshot", params, signal),
      );
      return { ok: true, snapshot };
    }
    case "find": {
      const max = action.max ?? DESK_V3_LIMITS.findMaxDefault;
      const result = await call(
        native,
        "find",
        { target: targetArg(action.target), max },
        signal,
      );
      if (!isRecord(result)) throw malformed("find result");
      return {
        ok: true,
        matches: readMatches(result["matches"], max),
        truncated: result["truncated"] === true,
      };
    }
    case "get": {
      const result = await call(
        native,
        "get",
        {
          target: targetArg(action.target),
          what: action.what,
          ...(action.attributes !== undefined
            ? { attributes: [...action.attributes] }
            : {}),
        },
        signal,
      );
      const value = isRecord(result)
        ? readGetValue(result["value"])
        : undefined;
      if (value === undefined) throw malformed("get result");
      return { ok: true, value };
    }
    case "invoke":
      await call(
        native,
        "invoke",
        { target: targetArg(action.target) },
        signal,
      );
      return { ok: true };
    case "set_value":
      await call(
        native,
        "setValue",
        { target: targetArg(action.target), value: action.value },
        signal,
      );
      return { ok: true };
    case "toggle": {
      const result = await call(
        native,
        "toggle",
        {
          target: targetArg(action.target),
          ...(action.state !== undefined ? { state: action.state } : {}),
        },
        signal,
      );
      const value = isRecord(result) ? result["value"] : undefined;
      if (value !== "on" && value !== "off") throw malformed("toggle result");
      return { ok: true, value };
    }
    case "select":
      await call(
        native,
        "select",
        {
          target: targetArg(action.target),
          ...(action.item !== undefined ? { item: action.item } : {}),
        },
        signal,
      );
      return { ok: true };
    case "expand":
      await call(
        native,
        "expand",
        {
          target: targetArg(action.target),
          state: action.state ?? "expanded",
        },
        signal,
      );
      return { ok: true };
    case "list_windows":
      return {
        ok: true,
        windows: readWindows(
          await call(
            native,
            "listWindows",
            action.app !== undefined ? { app: action.app } : {},
            signal,
          ),
        ),
      };
    case "open_app":
      return {
        ok: true,
        windows: readWindows(
          await call(
            native,
            "openApp",
            {
              app: action.app,
              args: [...(action.args ?? [])],
              ...(action.waitForTitle !== undefined
                ? { waitForTitle: action.waitForTitle }
                : {}),
            },
            signal,
          ),
        ),
      };
    case "close_app":
      await call(
        native,
        "closeApp",
        {
          app: action.app,
          ...(action.title !== undefined ? { title: action.title } : {}),
        },
        signal,
      );
      return { ok: true };
    case "window_state":
      return {
        ok: true,
        windows: readWindows(
          await call(
            native,
            "windowState",
            {
              app: action.app,
              state: action.state,
              ...(action.title !== undefined ? { title: action.title } : {}),
            },
            signal,
          ),
        ),
      };
    case "highlight": {
      const result = await call(
        native,
        "highlight",
        {
          target: targetArg(action.target),
          durationMs: action.durationMs ?? DESK_V3_LIMITS.highlightMsDefault,
        },
        signal,
      );
      if (!isRecord(result)) throw malformed("highlight result");
      const matches = readMatches(result["matches"], 1);
      if (matches.length !== 1) throw malformed("highlight result");
      return { ok: true, matches };
    }
  }
}
