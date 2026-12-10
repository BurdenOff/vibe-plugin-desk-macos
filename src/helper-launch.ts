/**
 * Start the macOS desk helper as its own app (BOFF-17995).
 *
 * The helper ships as "VibeControls Desk Helper.app" (bundle id
 * `com.vibecontrols.desk-helper`). Spawned as a child of the agent, macOS
 * would treat the agent's `bun` as the responsible process: the Accessibility
 * entry would read `bun` (and granting it would hand every Bun script control
 * of the Mac), and Screen Recording would get no entry at all. So the plugin
 * asks LaunchServices to open the bundle (`open -W -n -g`). The helper is then
 * its own responsible process and the entries name the helper. `-W` keeps
 * `open` running until that helper quits, so a helper that dies before it
 * connects (a broken signature, or a copy Gatekeeper refuses) is noticed at
 * once instead of at the hello timeout.
 *
 * A LaunchServices launch has no stdin/stdout pipes, so the two talk over a
 * Unix socket instead:
 *
 *   1. the plugin makes a private directory (mode 0700) and listens on a
 *      socket in it;
 *   2. it opens the bundle with `--socket <path> --token <random token>`;
 *   3. the helper connects and sends `{"hello":{"token","pid","protocol"}}`;
 *   4. the plugin accepts the first connection with the right token, stops
 *      listening, removes the directory and then speaks the JSON-lines
 *      protocol of `native.ts` over the connection.
 *
 * Only the person's own account can reach the directory, and a connection
 * without the token is closed. The helper exits when the connection closes,
 * which is how the plugin stops it: the plugin never signals a pid, because
 * the pid the helper reports could belong to another process by then.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { HelperProcess, SpawnHelper } from "./helper-bridge.js";

/** The bundle under the package's `bin/`. */
export const HELPER_APP_NAME = "VibeControls Desk Helper.app";
/** `CFBundleExecutable` of the bundle. */
export const HELPER_EXECUTABLE = "vibe-desk-macos-helper";

export const LAUNCH_LIMITS = {
  /** How long the helper has to connect after it is opened. */
  helloTimeoutMs: 15_000,
  /** The longest protocol line accepted (a screenshot is one line). */
  maxLineBytes: 64 * 1024 * 1024,
  /** macOS limits `sun_path` to 104 bytes, including the terminator. */
  maxSocketPathBytes: 103,
  /**
   * The wire protocol version the helper must speak. 3 (BOFF-19528): the
   * helper enforces atomic `expectedWindow` on `type`, generation-scoped
   * recording, click-swallowing `pick_point`, and independent `recording`
   * indicator; an older helper (protocol <= 2) would silently ignore
   * `expectedWindow`.
   */
  protocol: 3,
} as const;

/** One `open` run, as {@link spawnHelperApp} sees it. */
export interface LaunchedApp {
  /** Exit code of the launcher (not of the helper). */
  exitCode: Promise<number>;
  stderr: Promise<string>;
}

/** Open the app bundle at `appPath` with `args`. */
export type LaunchApp = (appPath: string, args: string[]) => LaunchedApp;

export interface HelperLaunchOptions {
  /** Defaults to LaunchServices through `/usr/bin/open -W -n -g`. */
  launch?: LaunchApp;
  /** Parent of the private socket directory. Defaults to the OS temp dir. */
  tempDir?: string;
  helloTimeoutMs?: number;
  maxLineBytes?: number;
}

/**
 * A {@link LaunchApp} that runs `<opener> -W -n -g <app> --args ...`: with
 * the default `/usr/bin/open`, LaunchServices opens a new instance of the
 * bundle in the background, and `open` exits when that instance quits.
 */
export function launchServicesLauncher(opener = "/usr/bin/open"): LaunchApp {
  return (appPath, args) => {
    const child = Bun.spawn(
      [opener, "-W", "-n", "-g", appPath, "--args", ...args],
      { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
    );
    return {
      exitCode: child.exited,
      stderr: new Response(child.stderr).text(),
    };
  };
}

/** Open the bundle through LaunchServices: a new instance, in the background. */
export const openWithLaunchServices: LaunchApp = launchServicesLauncher();

/**
 * The app bundle under `root/bin`, or null when it is not there. Makes sure
 * the executable is executable: some installers drop the mode bits from a
 * tarball, and the mode is not part of the plugin or code signature.
 */
export function helperAppPath(root: string | null): string | null {
  if (!root) return null;
  const app = join(root, "bin", HELPER_APP_NAME);
  const executable = join(app, "Contents", "MacOS", HELPER_EXECUTABLE);
  if (!existsSync(executable)) return null;
  try {
    const mode = statSync(executable).mode;
    if ((mode & 0o111) !== 0o111) chmodSync(executable, (mode & 0o777) | 0o555);
  } catch {
    // Read-only install: the launch reports it if the mode really is wrong.
  }
  return app;
}

/** Splits a byte stream into lines, refusing a line longer than `maxBytes`. */
export class LineSplitter {
  private readonly decoder = new TextDecoder();
  private buffer = "";

  constructor(private readonly maxBytes: number) {}

  /** The complete lines in `chunk`. Throws when a line is too long. */
  push(chunk: Uint8Array): string[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    const lines: string[] = [];
    let newline = this.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) lines.push(line);
      newline = this.buffer.indexOf("\n");
    }
    // A UTF-16 unit is at most three UTF-8 bytes; the check is a bound, not exact.
    if (this.buffer.length > this.maxBytes) {
      throw new Error("the macOS desk helper sent an oversized line");
    }
    return lines;
  }
}

/** Lines pushed by the socket, read by the bridge. */
class LineQueue implements AsyncIterable<string> {
  private readonly items: string[] = [];
  private wake: (() => void) | null = null;
  private ended = false;

  push(line: string): void {
    this.items.push(line);
    this.wake?.();
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<string> {
    while (true) {
      const item = this.items.shift();
      if (item !== undefined) {
        yield item;
        continue;
      }
      if (this.ended) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
      this.wake = null;
    }
  }
}

interface Hello {
  token: string;
  pid: number;
}

function parseHello(line: string): Hello | null {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof msg !== "object" || msg === null || !("hello" in msg)) return null;
  const hello: unknown = msg.hello;
  if (
    typeof hello !== "object" ||
    hello === null ||
    !("token" in hello) ||
    !("pid" in hello) ||
    !("protocol" in hello)
  ) {
    return null;
  }
  const { token, pid, protocol } = hello;
  if (
    typeof token !== "string" ||
    typeof pid !== "number" ||
    !Number.isInteger(pid) ||
    pid <= 1 ||
    protocol !== LAUNCH_LIMITS.protocol
  ) {
    return null;
  }
  return { token, pid };
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

interface Connection {
  splitter: LineSplitter;
  accepted: boolean;
}

/**
 * A {@link SpawnHelper} that opens the helper app through LaunchServices and
 * talks to it over a private Unix socket. `exited` resolves with a message
 * that says why the helper is gone.
 */
export function spawnHelperApp(
  appPath: string,
  options: HelperLaunchOptions = {},
): SpawnHelper {
  const launch = options.launch ?? openWithLaunchServices;
  const helloTimeoutMs = options.helloTimeoutMs ?? LAUNCH_LIMITS.helloTimeoutMs;
  const maxLineBytes = options.maxLineBytes ?? LAUNCH_LIMITS.maxLineBytes;

  return (): HelperProcess => {
    const token = randomBytes(32).toString("base64url");
    const lines = new LineQueue();
    let finished = false;
    let resolveExited!: (reason: string) => void;
    const exited = new Promise<string>((resolve) => {
      resolveExited = resolve;
    });

    let dir: string | null = null;
    let server: ReturnType<typeof Bun.listen<Connection>> | null = null;
    let peer: Bun.Socket<Connection> | null = null;
    let resolveConnected!: () => void;
    const connected = new Promise<void>((resolve) => {
      resolveConnected = resolve;
    });
    let helloTimer: ReturnType<typeof setTimeout> | null = null;
    // Bytes waiting for the connection (before the hello, or on backpressure).
    let outbox = Buffer.alloc(0);

    const cleanup = () => {
      server?.stop(false);
      server = null;
      if (dir) rmSync(dir, { recursive: true, force: true });
      dir = null;
    };

    const finish = (reason: string) => {
      if (finished) return;
      finished = true;
      if (helloTimer) clearTimeout(helloTimer);
      cleanup();
      const current = peer;
      peer = null;
      current?.end();
      lines.end();
      resolveExited(reason);
    };

    const flush = () => {
      while (peer && outbox.length) {
        const written = peer.write(outbox);
        if (written <= 0) return;
        outbox = outbox.subarray(written);
      }
    };

    const accept = (socket: Bun.Socket<Connection>) => {
      socket.data.accepted = true;
      peer = socket;
      if (helloTimer) clearTimeout(helloTimer);
      helloTimer = null;
      // One helper per launch: nobody else may connect now.
      cleanup();
      resolveConnected();
      flush();
    };

    const onLines = (socket: Bun.Socket<Connection>, chunk: Uint8Array) => {
      let received: string[];
      try {
        received = socket.data.splitter.push(chunk);
      } catch (err) {
        // finish() ends the helper's connection itself, after recording why;
        // ending it first would report a plain exit instead.
        if (socket.data.accepted)
          finish(err instanceof Error ? err.message : String(err));
        else socket.end();
        return;
      }
      for (const line of received) {
        if (socket.data.accepted) {
          lines.push(line);
          continue;
        }
        const hello = parseHello(line);
        if (!hello || peer || !sameToken(hello.token, token)) {
          // Not our helper: drop the connection, keep waiting for the real one.
          socket.end();
          return;
        }
        accept(socket);
      }
    };

    try {
      dir = mkdtempSync(join(options.tempDir ?? tmpdir(), "vibe-desk-"));
      chmodSync(dir, 0o700);
      const path = join(dir, "helper.sock");
      if (Buffer.byteLength(path) > LAUNCH_LIMITS.maxSocketPathBytes) {
        throw new Error(`the socket path ${path} is too long for macOS`);
      }
      server = Bun.listen<Connection>({
        unix: path,
        socket: {
          open(socket) {
            socket.data = {
              splitter: new LineSplitter(maxLineBytes),
              accepted: false,
            };
          },
          data: onLines,
          drain: flush,
          close(socket) {
            if (socket === peer) finish("the macOS desk helper exited");
          },
          error(socket) {
            if (socket === peer)
              finish("the connection to the macOS desk helper failed");
          },
        },
      });
      helloTimer = setTimeout(
        () =>
          finish(
            `the macOS desk helper did not start within ${Math.ceil(helloTimeoutMs / 1000)} s`,
          ),
        helloTimeoutMs,
      );
      const launched = launch(appPath, ["--socket", path, "--token", token]);
      // `open -W` exits when the helper quits. Before the hello that means
      // the helper never started; after it, the socket close says the rest.
      void launched.exitCode.then(async (code) => {
        if (peer || finished) return;
        const detail = (await launched.stderr.catch(() => "")).trim();
        if (peer || finished) return;
        finish(
          code === 0
            ? "the macOS desk helper quit before it connected"
            : `macOS could not open the desk helper (exit ${code})${detail ? `: ${detail.slice(0, 500)}` : ""}`,
        );
      });
    } catch (err) {
      finish(
        `could not start the macOS desk helper: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    return {
      write(line: string) {
        if (finished) throw new Error("the macOS desk helper is not running");
        outbox = Buffer.concat([outbox, Buffer.from(line)]);
        flush();
      },
      lines,
      kill() {
        // Closing the connection is the stop signal: the helper exits on it.
        finish("the macOS desk helper was stopped");
      },
      exited,
      connected,
    };
  };
}
