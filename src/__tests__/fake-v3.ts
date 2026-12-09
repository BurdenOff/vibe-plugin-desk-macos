/**
 * A stand-in for the helper's desk contract v3 methods (`V3.swift`): a small
 * in-memory Mac with apps, windows and Accessibility trees, answering each
 * method in the helper's wire shape and with its rules (one match or
 * nothing, exact selector matching from the window down, secure fields never
 * read, the session lock). The real resolver is Swift and is checked on a
 * real Mac (README, "Verifying on a Mac").
 */
import { MacNativeError, type MacV3Method } from "../native.js";

export interface FakeAxNode {
  role: string;
  name?: string;
  automationId?: string;
  className?: string;
  value?: string | number;
  secure?: boolean;
  enabled?: boolean;
  /** AXPress works. */
  pressable?: boolean;
  /** AXValue can be set. */
  settable?: boolean;
  expanded?: boolean;
  /** Item names inside a list or pop-up. */
  items?: string[];
  bounds: { x: number; y: number; w: number; h: number };
  children?: FakeAxNode[];
}

export interface FakeWindow {
  title: string;
  subrole?: string;
  bounds: { x: number; y: number; w: number; h: number };
  state: "normal" | "minimized" | "maximized";
  children: FakeAxNode[];
  hasCloseButton?: boolean;
}

export interface FakeApp {
  bundleId: string;
  name: string;
  pid: number;
  windows: FakeWindow[];
  /** Answers a polite quit with true. */
  quits?: boolean;
}

type Json = Record<string, unknown>;
type Element =
  | { kind: "node"; node: FakeAxNode; app: FakeApp; window: FakeWindow }
  | { kind: "window"; app: FakeApp; window: FakeWindow };

const button = (name: string, id: string, x: number): FakeAxNode => ({
  role: "AXButton",
  name,
  automationId: id,
  pressable: true,
  bounds: { x, y: 300, w: 40, h: 40 },
});

/** TextEdit with a document and a form, Calculator with its keypad. */
export function defaultFakeApps(): FakeApp[] {
  return [
    {
      bundleId: "com.apple.TextEdit",
      name: "TextEdit",
      pid: 101,
      quits: true,
      windows: [
        {
          title: "notes.txt",
          subrole: "AXStandardWindow",
          bounds: { x: 100, y: 80, w: 600, h: 400 },
          state: "normal",
          hasCloseButton: true,
          children: [
            {
              role: "AXScrollArea",
              bounds: { x: 100, y: 110, w: 600, h: 370 },
              children: [
                {
                  role: "AXTextArea",
                  automationId: "First Text View",
                  value: "hello",
                  settable: true,
                  bounds: { x: 100, y: 110, w: 600, h: 370 },
                },
              ],
            },
            {
              role: "AXButton",
              name: "Save",
              automationId: "save",
              pressable: true,
              bounds: { x: 600, y: 85, w: 60, h: 20 },
            },
            {
              role: "AXCheckBox",
              name: "Bold",
              value: 0,
              pressable: true,
              bounds: { x: 500, y: 85, w: 20, h: 20 },
            },
            {
              role: "AXPopUpButton",
              name: "style",
              value: "Regular",
              pressable: true,
              items: ["Regular", "Bold"],
              bounds: { x: 400, y: 85, w: 80, h: 20 },
            },
            {
              role: "AXRow",
              className: "AXOutlineRow",
              name: "Folder",
              expanded: false,
              bounds: { x: 110, y: 140, w: 100, h: 20 },
            },
            {
              role: "AXSecureTextField",
              name: "Password",
              value: "hunter2",
              settable: true,
              bounds: { x: 110, y: 170, w: 100, h: 20 },
            },
          ],
        },
      ],
    },
    {
      bundleId: "com.apple.calculator",
      name: "Calculator",
      pid: 202,
      quits: true,
      windows: [
        {
          title: "Calculator",
          subrole: "AXStandardWindow",
          bounds: { x: 60, y: 350, w: 200, h: 350 },
          state: "normal",
          children: [
            {
              role: "AXGroup",
              automationId: "keypad",
              bounds: { x: 60, y: 380, w: 200, h: 300 },
              children: [
                button("7", "Seven", 70),
                button("8", "Eight", 116),
                button("Add", "Add", 162),
              ],
            },
          ],
        },
      ],
    },
  ];
}

const nameMatches = (node: FakeAxNode, cond: Json): boolean =>
  (cond["role"] === undefined || cond["role"] === node.role) &&
  (cond["name"] === undefined || cond["name"] === node.name) &&
  (cond["automationId"] === undefined ||
    cond["automationId"] === node.automationId) &&
  (cond["className"] === undefined || cond["className"] === node.className);

const isRecord = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** `*` and `?` as in V3.swift's wildcardMatch. */
function wildcard(pattern: string, text: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "s").test(text);
}

export class FakeAxDesk {
  apps: FakeApp[];
  locked = false;
  onConsole = true;
  permissions = { accessibility: true, screenRecording: true };
  /** Apps open_app may start, by bundle id. */
  registered = new Map<string, FakeApp>();
  /** Highlight outlines drawn, newest last. */
  readonly outlines: Array<{ ref: string; durationMs: number }> = [];
  /** Replaces one method's answer with this raw value (to test the readers). */
  rawAnswer: { method: MacV3Method; value: unknown } | null = null;
  private refs = new Map<string, Element>();
  private counter = 0;

  constructor(apps: FakeApp[] = defaultFakeApps()) {
    this.apps = apps;
    this.registered.set("com.apple.Chess", {
      bundleId: "com.apple.Chess",
      name: "Chess",
      pid: 303,
      quits: false,
      windows: [
        {
          title: "Game 1",
          bounds: { x: 0, y: 25, w: 900, h: 600 },
          state: "normal",
          children: [],
        },
      ],
    });
  }

  call(method: MacV3Method, params: Json): unknown {
    if (this.rawAnswer?.method === method) return this.rawAnswer.value;
    if (method === "session") {
      return {
        present: true,
        locked: this.locked,
        onConsole: this.onConsole,
        user: "ec2-user",
        width: 1024,
        height: 768,
        scale: 2,
        permissions: { ...this.permissions },
      };
    }
    if (this.locked) {
      throw new MacNativeError(
        "DESK_UNAVAILABLE",
        "this Mac's screen is locked",
        undefined,
        { reason: "locked" },
      );
    }
    switch (method) {
      case "find":
        return this.find(params);
      case "get":
        return { value: this.get(params) };
      case "invoke":
        this.press(this.one(params["target"]));
        return null;
      case "setValue": {
        const el = this.one(params["target"]);
        if (el.kind !== "node" || !el.node.settable)
          throw this.unsupported("value cannot be set");
        if (FakeAxDesk.secure(el.node))
          throw this.unsupported(
            "a secure text field is filled only by secret_fill",
          );
        el.node.value = String(params["value"]);
        return null;
      }
      case "toggle": {
        const el = this.one(params["target"]);
        if (el.kind !== "node" || typeof el.node.value !== "number")
          throw this.unsupported("no on or off state");
        const on = el.node.value !== 0;
        if (params["state"] === undefined || (params["state"] === "on") !== on)
          el.node.value = on ? 0 : 1;
        return { value: el.node.value !== 0 ? "on" : "off" };
      }
      case "select": {
        const el = this.one(params["target"]);
        if (el.kind !== "node") throw this.unsupported("not a list");
        const item = params["item"];
        if (typeof item === "string") {
          if (!el.node.items?.includes(item))
            throw this.notFound(`no item '${item}'`);
          el.node.value = item;
        }
        return null;
      }
      case "expand": {
        const el = this.one(params["target"]);
        if (el.kind !== "node" || el.node.expanded === undefined)
          throw this.unsupported("does not expand");
        el.node.expanded = params["state"] !== "collapsed";
        return null;
      }
      case "listWindows":
        return {
          windows: this.appsMatching(params["app"]).flatMap((app) =>
            app.windows.map((w) => this.windowDict(app, w)),
          ),
        };
      case "openApp":
        return this.openApp(params);
      case "closeApp":
        return this.closeApp(params);
      case "windowState": {
        const found = this.windowsMatching(
          String(params["app"]),
          params["title"],
        );
        const first = found[0];
        if (!first) throw this.notFound("no window");
        const state = params["state"];
        if (
          state !== "normal" &&
          state !== "minimized" &&
          state !== "maximized"
        )
          throw this.unsupported("unknown state");
        first.window.state = state;
        return { windows: [this.windowDict(first.app, first.window)] };
      }
      case "highlight": {
        const el = this.one(params["target"]);
        const match = this.match(el);
        this.outlines.push({
          ref: String(match["ref"]),
          durationMs: Number(params["durationMs"]),
        });
        return { matches: [match] };
      }
      case "treeSnapshot":
        return this.tree(params);
      default:
        throw new MacNativeError("UNSUPPORTED", `unknown method ${method}`);
    }
  }

  // --- helpers mirroring V3.swift

  private notFound(
    message: string,
    matches = 0,
    candidates: Json[] = [],
  ): MacNativeError {
    return new MacNativeError("TARGET_NOT_FOUND", message, undefined, {
      matches,
      ...(candidates.length ? { candidates } : {}),
    });
  }

  private unsupported(message: string): MacNativeError {
    return new MacNativeError("UNSUPPORTED_ON_DESK", message);
  }

  private appsMatching(name: unknown): FakeApp[] {
    if (typeof name !== "string") return this.apps;
    const wanted = name.toLowerCase();
    return this.apps.filter(
      (a) =>
        a.bundleId.toLowerCase() === wanted || a.name.toLowerCase() === wanted,
    );
  }

  private windowsMatching(
    app: string,
    title: unknown,
  ): Array<{ app: FakeApp; window: FakeWindow }> {
    return this.appsMatching(app).flatMap((a) =>
      a.windows
        .filter(
          (w) =>
            typeof title !== "string" ||
            w.title.toLowerCase().includes(title.toLowerCase()),
        )
        .map((window) => ({ app: a, window })),
    );
  }

  /** v3 refs are numbered for the helper's lifetime and never reused. */
  private addRef(el: Element): string {
    this.counter += 1;
    const ref = `a${this.counter}`;
    this.refs.set(ref, el);
    return ref;
  }

  private resetRefs(): void {
    this.refs.clear();
  }

  private match(el: Element, withWindow = false): Json {
    const windowMeta: Json | undefined = withWindow
      ? {
          app: el.app.bundleId,
          title: el.window.title,
          processName: el.app.name,
          ...(el.window.subrole ? { className: el.window.subrole } : {}),
        }
      : undefined;
    if (el.kind === "window") {
      return {
        ref: this.addRef(el),
        role: "AXWindow",
        name: el.window.title,
        className: el.window.subrole,
        enabled: true,
        visible: el.window.state !== "minimized",
        bounds: el.window.bounds,
        ...(windowMeta ? { window: windowMeta } : {}),
      };
    }
    const n = el.node;
    return {
      ref: this.addRef(el),
      role: n.role,
      ...(n.name !== undefined ? { name: n.name } : {}),
      ...(n.automationId !== undefined ? { automationId: n.automationId } : {}),
      ...(n.className !== undefined ? { className: n.className } : {}),
      ...(typeof n.value === "string" && !FakeAxDesk.secure(n)
        ? { value: n.value }
        : {}),
      enabled: n.enabled !== false,
      visible: el.window.state !== "minimized",
      bounds: n.bounds,
      selector: {
        by: "selector",
        platform: "ax",
        app: el.app.bundleId,
        window: { title: el.window.title },
        path: [
          {
            role: n.role,
            ...(n.automationId
              ? { automationId: n.automationId }
              : { name: n.name }),
          },
        ],
      },
      ...(windowMeta ? { window: windowMeta } : {}),
    };
  }

  private windowDict(app: FakeApp, window: FakeWindow): Json {
    return {
      app: app.bundleId,
      title: window.title,
      processName: app.name,
      pid: app.pid,
      bounds: window.bounds,
      state: window.state,
      focused: app === this.apps[0] && window === app.windows[0],
    };
  }

  private resolveSelector(target: Json): Element[] {
    if (target["platform"] !== "ax")
      throw this.unsupported("the macOS desk resolves only ax selectors");
    const path = target["path"];
    if (!Array.isArray(path) || path.length === 0)
      throw this.notFound("the selector has no path");
    const apps =
      typeof target["app"] === "string"
        ? this.appsMatching(target["app"])
        : this.apps.slice(0, 1);
    const cond = isRecord(target["window"]) ? target["window"] : {};
    let current: Array<{
      children: FakeAxNode[];
      node?: FakeAxNode;
      app: FakeApp;
      window: FakeWindow;
    }> = [];
    for (const app of apps) {
      for (const window of app.windows) {
        const title = cond["title"];
        if (typeof title === "string") {
          const ok =
            cond["titleMatch"] === "wildcard"
              ? wildcard(title, window.title)
              : title === window.title;
          if (!ok) continue;
        }
        if (
          typeof cond["class"] === "string" &&
          cond["class"] !== window.subrole
        )
          continue;
        if (
          typeof cond["processName"] === "string" &&
          cond["processName"] !== app.name
        )
          continue;
        current.push({ children: window.children, app, window });
      }
    }
    for (const step of path) {
      if (!isRecord(step)) return [];
      const next: typeof current = [];
      for (const parent of current) {
        const found = parent.children.filter((c) => nameMatches(c, step));
        const index = step["index"];
        const picked =
          typeof index === "number"
            ? found[index]
              ? [found[index]]
              : []
            : found;
        for (const node of picked)
          next.push({
            children: node.children ?? [],
            node,
            app: parent.app,
            window: parent.window,
          });
      }
      current = next;
    }
    return current.flatMap((c) =>
      c.node
        ? [
            {
              kind: "node" as const,
              node: c.node,
              app: c.app,
              window: c.window,
            },
          ]
        : [],
    );
  }

  private elements(target: unknown): Element[] {
    if (!isRecord(target)) throw this.notFound("no target");
    switch (target["by"]) {
      case "selector":
        return this.resolveSelector(target);
      case "ref": {
        const el = this.refs.get(String(target["ref"]));
        return el ? [el] : [];
      }
      case "window": {
        const first = this.windowsMatching(
          String(target["app"]),
          target["title"],
        )[0];
        return first
          ? [{ kind: "window", app: first.app, window: first.window }]
          : [];
      }
      case "point": {
        const x = Number(target["x"]);
        const y = Number(target["y"]);
        for (const app of this.apps) {
          for (const window of app.windows) {
            for (const node of window.children) {
              const b = node.bounds;
              if (x >= b.x && x < b.x + b.w && y >= b.y && y < b.y + b.h)
                return [{ kind: "node", node, app, window }];
            }
          }
        }
        return [];
      }
      default:
        throw this.unsupported(
          `the macOS desk cannot resolve a ${String(target["by"])} target`,
        );
    }
  }

  private one(target: unknown): Element {
    const found = this.elements(target);
    if (found.length === 1) return found[0]!;
    if (found.length === 0)
      throw this.notFound("no element matches the target");
    throw this.notFound(
      `${found.length} elements match the target; make it more exact`,
      found.length,
      found.slice(0, 5).map((el) => this.match(el)),
    );
  }

  private static secure(node: FakeAxNode): boolean {
    return node.secure === true || node.role === "AXSecureTextField";
  }

  private press(el: Element): void {
    if (el.kind !== "node" || !el.node.pressable)
      throw this.unsupported("does not support AXPress");
  }

  private find(params: Json): Json {
    const found = this.elements(params["target"]);
    const max = typeof params["max"] === "number" ? params["max"] : 10;
    this.resetRefs();
    return {
      matches: found.slice(0, max).map((el) => this.match(el, true)),
      truncated: found.length > max,
    };
  }

  private get(params: Json): unknown {
    const el = this.one(params["target"]);
    const what = params["what"];
    if (el.kind === "window") {
      if (what === "state") return el.window.state;
      if (what === "bounds") return el.window.bounds;
      if (what === "attributes")
        return { AXRole: "AXWindow", AXTitle: el.window.title };
      return el.window.title;
    }
    const n = el.node;
    switch (what) {
      case "name":
        return n.name ?? null;
      case "text":
      case "value":
        if (FakeAxDesk.secure(n)) return null;
        return n.value ?? (what === "text" ? (n.name ?? null) : null);
      case "state":
        return {
          enabled: String(n.enabled !== false),
          visible: "true",
          focused: "false",
          ...(typeof n.value === "number"
            ? { checked: String(n.value !== 0) }
            : {}),
          ...(n.expanded !== undefined ? { expanded: String(n.expanded) } : {}),
        };
      case "bounds":
        return n.bounds;
      case "attributes":
        return { AXRole: n.role, ...(n.name ? { AXTitle: n.name } : {}) };
      default:
        throw this.unsupported(`get cannot read '${String(what)}'`);
    }
  }

  private openApp(params: Json): Json {
    const name = String(params["app"]);
    if (name.includes("/"))
      throw this.notFound(
        `'${name}' is not an application registered on this Mac`,
      );
    if (name.toLowerCase() === "com.apple.terminal")
      throw this.unsupported(`${name} runs commands`);
    const app =
      this.registered.get(name) ??
      this.apps.find((a) => a.bundleId === name || a.name === name);
    if (!app)
      throw this.notFound(
        `'${name}' is not an application registered on this Mac`,
      );
    if (!this.apps.includes(app)) this.apps.push(app);
    const wait = params["waitForTitle"];
    const windows =
      typeof wait === "string"
        ? app.windows.filter((w) => w.title.includes(wait))
        : app.windows;
    if (typeof wait === "string" && windows.length === 0)
      throw new MacNativeError("TIMEOUT", `no window titled '${wait}' showed`);
    return { windows: windows.map((w) => this.windowDict(app, w)) };
  }

  private closeApp(params: Json): null {
    const name = String(params["app"]);
    const apps = this.appsMatching(name);
    if (apps.length === 0) throw this.notFound(`${name} is not running`);
    const title = params["title"];
    if (typeof title === "string") {
      const found = this.windowsMatching(name, title);
      if (found.length === 0)
        throw this.notFound(`no window of ${name} titled '${title}'`);
      if (found.some((f) => !f.window.hasCloseButton))
        throw this.unsupported("has no close button");
      for (const f of found)
        f.app.windows = f.app.windows.filter((w) => w !== f.window);
      return null;
    }
    if (!apps.some((a) => a.quits))
      throw this.unsupported(`${name} did not accept a polite quit`);
    this.apps = this.apps.filter((a) => !apps.includes(a) || !a.quits);
    return null;
  }

  private tree(params: Json): Json {
    const scope = isRecord(params["scope"]) ? params["scope"] : {};
    let root: Element;
    if (isRecord(scope["target"])) root = this.one(scope["target"]);
    else {
      const app =
        typeof scope["app"] === "string"
          ? scope["app"]
          : this.apps[0]!.bundleId;
      const first = this.windowsMatching(app, scope["title"])[0];
      if (!first) throw this.notFound(`no window of ${app}`);
      root = { kind: "window", app: first.app, window: first.window };
    }
    const maxNodes =
      typeof params["maxNodes"] === "number" ? params["maxNodes"] : 2000;
    const maxDepth = typeof params["depth"] === "number" ? params["depth"] : 64;
    const withAttributes = params["attributes"] !== undefined;
    this.resetRefs();
    const nodes: Json[] = [];
    let truncated = false;
    const walk = (el: Element, depth: number, parent?: string): void => {
      if (nodes.length >= maxNodes) {
        truncated = true;
        return;
      }
      const node: Json = {
        ...this.match(el),
        depth,
        ...(parent ? { parentRef: parent } : {}),
      };
      delete node["selector"];
      if (withAttributes) node["attributes"] = { AXRole: String(node["role"]) };
      nodes.push(node);
      const kids =
        el.kind === "window" ? el.window.children : (el.node.children ?? []);
      if (depth >= maxDepth) {
        if (kids.length) truncated = true;
        return;
      }
      for (const kid of kids)
        walk(
          { kind: "node", node: kid, app: el.app, window: el.window },
          depth + 1,
          String(node["ref"]),
        );
    };
    walk(root, 0);
    return {
      format: "desk-tree-v1",
      nodes,
      truncated,
      window: this.windowDict(root.app, root.window),
    };
  }
}
