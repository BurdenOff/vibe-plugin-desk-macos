/**
 * The desk meta's app scope on the macOS desk (BOFF-18648; the meta's
 * `enforcesAppScope`, BOFF-18156).
 *
 * On a person's own Mac the desk meta passes the apps the person approved
 * for a Steward as `context.appScope` (`{ apps }`, trimmed and lower-cased).
 * The backend reads it here and sends it to the Swift helper with every
 * screen request; the helper holds it (`Scope.swift`). The key check below
 * runs in the backend, before the helper is asked: it needs no macOS call.
 */

/** Most approved apps a scope may hold (the meta accepts 64). */
const MAX_SCOPE_APPS = 64;
/** Longest app name in a scope (the desk meta accepts 256). */
const MAX_SCOPE_APP = 256;
/** Longest key combination a refusal names. */
const MAX_REFUSED_COMBO = 64;

/**
 * Read `context.appScope`: the approved names, trimmed and lower-cased.
 * Undefined when there is none, null when it is malformed: a malformed scope
 * must refuse the action, never run it unscoped.
 */
export function readAppScope(context: object): string[] | undefined | null {
  // The SDK's act() context does not declare `appScope` (the desk meta adds
  // it), so it is read as unknown and checked field by field below.
  const scope = (context as { appScope?: unknown }).appScope;
  if (scope === undefined) return undefined;
  if (typeof scope !== "object" || scope === null) return null;
  // Narrowed to a non-null object above; `apps` is still checked as unknown.
  const apps = (scope as { apps?: unknown }).apps;
  if (!Array.isArray(apps) || apps.length > MAX_SCOPE_APPS) return null;
  const names: string[] = [];
  for (const app of apps) {
    if (typeof app !== "string" || app.length > MAX_SCOPE_APP) return null;
    const name = app.trim().toLowerCase();
    if (name) names.push(name);
  }
  return names;
}

const CMD = new Set(["cmd", "command", "meta", "super", "win", "os"]);
const CTRL = new Set(["ctrl", "control"]);
const ALT = new Set(["alt", "option", "opt"]);
const SHIFT = new Set(["shift"]);
const ESCAPE = new Set(["escape", "esc"]);
const ARROWS = new Set([
  "up",
  "down",
  "left",
  "right",
  "arrowup",
  "arrowdown",
  "arrowleft",
  "arrowright",
]);
const LAUNCHER_KEY =
  /^(xf86|launch|browser|mail|media|audio|volume|power|sleep|wake|eject|search$|calculator$|mycomputer$|explorer$|globe$|fn$)/;
const PRINT_KEYS = new Set(["print", "printscreen", "sys_req", "sysreq"]);
const FUNCTION_KEY = /^f([1-9]|1[0-9]|2[0-4])$/;

interface Chord {
  cmd: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

/**
 * Why macOS handles `main` pressed with `chord` instead of the app in front,
 * or null. Mirrors the macOS list of the desk meta's `systemShortcut`
 * (BOFF-18641): Cmd is the ordinary app modifier, so only the known system
 * chords are refused.
 */
function macReason(main: string, c: Chord): string | null {
  if (LAUNCHER_KEY.test(main)) return "a launcher or system key";
  if (PRINT_KEYS.has(main)) return "the screenshot key";
  const system = (() => {
    // Spotlight, Finder search, input sources, the emoji and symbols panel.
    if (main === "space" || main === " ") return c.cmd || c.ctrl;
    // The app switcher. Cmd+` cycles the front app's own windows and stays.
    if (c.cmd && main === "tab") return true;
    // Force Quit.
    if (c.cmd && c.alt && ESCAPE.has(main)) return true;
    // Screenshot tools.
    if (c.cmd && c.shift && ["3", "4", "5", "6"].includes(main)) return true;
    // Lock the screen, log out.
    if (c.cmd && (c.ctrl || c.shift) && main === "q") return true;
    // Show or hide the Dock.
    if (c.cmd && c.alt && main === "d") return true;
    // Mission Control, App Exposé and Spaces.
    if (c.ctrl && ARROWS.has(main)) return true;
    // Keyboard access to the menu bar, Dock, windows, toolbar and status menus.
    const fn = FUNCTION_KEY.exec(main);
    if (fn && c.ctrl && Number(fn[1]) <= 8) return true;
    // Mission Control, Launchpad and Show Desktop; VoiceOver.
    if (["f3", "f4", "f11"].includes(main) && !c.shift && !c.alt && !c.ctrl) {
      return true;
    }
    return c.cmd && main === "f5";
  })();
  return system ? "a macOS system shortcut" : null;
}

/**
 * The reason a `key` action is a macOS system shortcut, or null. The helper
 * reads the whole `keys` array as one chord: it holds every modifier in the
 * array and presses every other key with all of them (`["cmd", "space"]` is
 * Cmd+Space), so each key is checked with every modifier the array names.
 */
export function macSystemShortcut(keys: readonly string[]): string | null {
  const parts = keys.flatMap((k) =>
    (k.length > 1 && k.includes("+") ? k.split("+") : [k]).map((p) =>
      p.trim().toLowerCase(),
    ),
  );
  const chord: Chord = { cmd: false, ctrl: false, alt: false, shift: false };
  const mains: string[] = [];
  for (const part of parts) {
    if (CMD.has(part)) chord.cmd = true;
    else if (CTRL.has(part)) chord.ctrl = true;
    else if (ALT.has(part)) chord.alt = true;
    else if (SHIFT.has(part)) chord.shift = true;
    else mains.push(part);
  }
  for (const main of mains) {
    const reason = macReason(main, chord);
    if (reason) return reason;
  }
  return null;
}

/** `value` with control and invisible formatting characters shown as `?`. */
export function printableCombo(value: string): string {
  return [...value]
    .map((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      const unsafe =
        c < 0x20 ||
        (c >= 0x7f && c <= 0x9f) ||
        (c >= 0x200b && c <= 0x200f) ||
        (c >= 0x2028 && c <= 0x202e) ||
        (c >= 0x2060 && c <= 0x2069) ||
        c === 0xfeff;
      return unsafe ? "?" : ch;
    })
    .join("")
    .slice(0, MAX_REFUSED_COMBO);
}
