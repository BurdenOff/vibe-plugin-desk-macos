/**
 * The LaunchServices transport for the helper app (BOFF-17995): a private
 * Unix socket, a token hello, and the reasons `exited` reports. A fake
 * launcher plays the helper by connecting to the socket the way the Swift
 * helper does.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { HelperProcess } from "../helper-bridge.js";
import {
  HELPER_APP_NAME,
  HELPER_EXECUTABLE,
  helperAppPath,
  LAUNCH_LIMITS,
  type LaunchApp,
  launchServicesLauncher,
  LineSplitter,
  spawnHelperApp,
} from "../helper-launch.js";

let scratch = "";

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "desk-launch-test-"));
});

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true });
});

/** The value after `name` in a launch's arguments. */
function arg(args: string[], name: string): string {
  const i = args.indexOf(name);
  if (i < 0 || i + 1 >= args.length) throw new Error(`no ${name}`);
  return args[i + 1]!;
}

interface FakeHelper {
  /** Lines the fake helper received from the plugin. */
  received: string[];
  send(line: string): void;
  /** Bytes with no newline added. */
  sendRaw(bytes: string): void;
  close(): void;
}

/** Connect to the plugin's socket like the Swift helper. */
async function connectHelper(path: string): Promise<FakeHelper> {
  const received: string[] = [];
  const splitter = new LineSplitter(1 << 20);
  const socket = await Bun.connect({
    unix: path,
    socket: {
      data(_socket, chunk) {
        received.push(...splitter.push(chunk));
      },
    },
  });
  return {
    received,
    send: (line) => void socket.write(`${line}\n`),
    sendRaw: (bytes) => void socket.write(bytes),
    close: () => socket.end(),
  };
}

function hello(
  token: string,
  pid = 4242,
  protocol: number = LAUNCH_LIMITS.protocol,
): string {
  return JSON.stringify({ hello: { token, pid, protocol } });
}

/**
 * A launcher that records each launch and hands back its arguments. Without
 * an exit code it never exits, like `open -W` while the helper runs.
 */
function recordingLauncher(exitCode?: number, stderr = "") {
  const launches: Array<{ app: string; args: string[] }> = [];
  let resolveLaunched!: (args: string[]) => void;
  const launched = new Promise<string[]>((resolve) => {
    resolveLaunched = resolve;
  });
  const launch: LaunchApp = (app, args) => {
    launches.push({ app, args });
    resolveLaunched(args);
    return {
      exitCode:
        exitCode === undefined
          ? new Promise<number>(() => {})
          : Promise.resolve(exitCode),
      stderr: Promise.resolve(stderr),
    };
  };
  return { launch, launches, launched };
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

async function readLines(proc: HelperProcess, count: number) {
  const out: string[] = [];
  for await (const line of proc.lines) {
    out.push(line);
    if (out.length === count) break;
  }
  return out;
}

describe("spawnHelperApp", () => {
  it("opens the app with a socket and token, then speaks JSON lines", async () => {
    const { launch, launches, launched } = recordingLauncher();
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch,
      tempDir: scratch,
    })();
    // Written before the helper connects: kept until it does.
    proc.write('{"id":1,"method":"permissions"}\n');

    const args = await launched;
    expect(launches[0]!.app).toBe("/Apps/Helper.app");
    const path = arg(args, "--socket");
    const token = arg(args, "--token");
    expect(token.length).toBeGreaterThanOrEqual(43);
    // The private directory is the owner's only.
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);

    const helper = await connectHelper(path);
    helper.send(hello(token));
    await waitFor(() => helper.received.length === 1);
    expect(helper.received).toEqual(['{"id":1,"method":"permissions"}']);
    // Once accepted, nobody else can connect: the directory is gone.
    await waitFor(() => !existsSync(dirname(path)));

    proc.write('{"id":2,"method":"snapshot"}\n');
    await waitFor(() => helper.received.length === 2);

    const reading = readLines(proc, 2);
    helper.send('{"id":1,"ok":true,"result":{}}');
    helper.send('{"event":"kill","source":"menu"}');
    expect(await reading).toEqual([
      '{"id":1,"ok":true,"result":{}}',
      '{"event":"kill","source":"menu"}',
    ]);

    helper.close();
    expect(await proc.exited).toBe("the macOS desk helper exited");
    expect(() => proc.write("x\n")).toThrow("not running");
  });

  it("drops a connection with the wrong token or a bad hello and waits for the real helper", async () => {
    const { launch, launched } = recordingLauncher();
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch,
      tempDir: scratch,
    })();
    const args = await launched;
    const path = arg(args, "--socket");
    const token = arg(args, "--token");

    const intruder = await connectHelper(path);
    intruder.send(hello("x".repeat(token.length)));
    const garbled = await connectHelper(path);
    garbled.send("not json");
    const oldProtocol = await connectHelper(path);
    oldProtocol.send(hello(token, 4242, 0));
    // A helper from before BOFF-18648 speaks protocol 1 and would ignore the app scope;
    // a helper from before BOFF-19528 speaks protocol 2 and would ignore expectedWindow.
    const scopeless = await connectHelper(path);
    scopeless.send(hello(token, 4242, 1));
    const unbound = await connectHelper(path);
    unbound.send(hello(token, 4242, 2));
    const badPid = await connectHelper(path);
    badPid.send(hello(token, 1));
    const noHello = await connectHelper(path);
    noHello.send('{"id":1}');

    const helper = await connectHelper(path);
    helper.send(hello(token));
    proc.write("ping\n");
    await waitFor(() => helper.received.length === 1);
    expect(intruder.received).toEqual([]);
    expect(garbled.received).toEqual([]);
    expect(scopeless.received).toEqual([]);
    expect(unbound.received).toEqual([]);
    expect(oldProtocol.received).toEqual([]);
    expect(badPid.received).toEqual([]);
    expect(noHello.received).toEqual([]);

    proc.kill();
    expect(await proc.exited).toBe("the macOS desk helper was stopped");
  });

  it("says so when the helper never connects", async () => {
    const { launch } = recordingLauncher();
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch,
      tempDir: scratch,
      helloTimeoutMs: 30,
    })();
    expect(await proc.exited).toBe(
      "the macOS desk helper did not start within 1 s",
    );
  });

  it("reports why macOS could not open the app", async () => {
    const { launch } = recordingLauncher(
      1,
      "LSOpenURLsWithRole() failed with error -10810\n",
    );
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch,
      tempDir: scratch,
    })();
    expect(await proc.exited).toBe(
      "macOS could not open the desk helper (exit 1): LSOpenURLsWithRole() failed with error -10810",
    );
  });

  it("reports a failed launch without stderr, and a helper that quit before it connected", async () => {
    const failed = spawnHelperApp("/Apps/Helper.app", {
      launch: recordingLauncher(2).launch,
      tempDir: scratch,
    })();
    expect(await failed.exited).toBe(
      "macOS could not open the desk helper (exit 2)",
    );

    // `open -W` exits 0 when the helper quits: before the hello, the helper
    // never started (for example it crashed at once).
    const quit = spawnHelperApp("/Apps/Helper.app", {
      launch: recordingLauncher(0).launch,
      tempDir: scratch,
    })();
    expect(await quit.exited).toBe(
      "the macOS desk helper quit before it connected",
    );
  });

  it("ignores the launcher once the helper is connected", async () => {
    let exit!: (code: number) => void;
    let resolveArgs!: (args: string[]) => void;
    const launched = new Promise<string[]>((r) => {
      resolveArgs = r;
    });
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch: (_app, args) => {
        resolveArgs(args);
        return {
          exitCode: new Promise<number>((r) => {
            exit = r;
          }),
          stderr: Promise.resolve(""),
        };
      },
      tempDir: scratch,
    })();
    const args = await launched;
    const helper = await connectHelper(arg(args, "--socket"));
    helper.send(hello(arg(args, "--token")));
    await proc.connected;
    exit(0);
    proc.write("ping\n");
    await waitFor(() => helper.received.length === 1);
    helper.close();
    expect(await proc.exited).toBe("the macOS desk helper exited");
  });

  it("refuses a socket path macOS cannot bind", async () => {
    const deep = join(scratch, "d".repeat(LAUNCH_LIMITS.maxSocketPathBytes));
    mkdirSync(deep);
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch: recordingLauncher().launch,
      tempDir: deep,
    })();
    expect(String(await proc.exited)).toMatch(
      /^could not start the macOS desk helper: the socket path .* is too long for macOS$/,
    );
  });

  it("ends the connection on an oversized line", async () => {
    const { launch, launched } = recordingLauncher();
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch,
      tempDir: scratch,
      maxLineBytes: 64,
    })();
    const args = await launched;
    const helper = await connectHelper(arg(args, "--socket"));
    helper.send(hello(arg(args, "--token")));
    proc.write("ping\n");
    await waitFor(() => helper.received.length === 1);
    // No newline yet: the line keeps growing past the limit.
    helper.sendRaw("y".repeat(200));
    expect(await proc.exited).toBe(
      "the macOS desk helper sent an oversized line",
    );
  });

  it("drops an unauthenticated connection that floods the socket", async () => {
    const { launch, launched } = recordingLauncher();
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch,
      tempDir: scratch,
      maxLineBytes: 64,
      helloTimeoutMs: 200,
    })();
    const args = await launched;
    const flood = await connectHelper(arg(args, "--socket"));
    flood.sendRaw("z".repeat(200));
    // Still waiting for the real helper; the flood did not end the launch.
    expect(await proc.exited).toContain("did not start");
  });

  it("stops the helper by closing its connection, never by signalling a pid", async () => {
    const sleeper = Bun.spawn(["sleep", "30"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      const { launch, launched } = recordingLauncher();
      const proc = spawnHelperApp("/Apps/Helper.app", {
        launch,
        tempDir: scratch,
      })();
      const args = await launched;
      let closed = false;
      const splitter = new LineSplitter(1024);
      const received: string[] = [];
      const socket = await Bun.connect({
        unix: arg(args, "--socket"),
        socket: {
          data: (_s, chunk) => void received.push(...splitter.push(chunk)),
          close: () => {
            closed = true;
          },
        },
      });
      // The hello names another process: it must survive the stop.
      socket.write(`${hello(arg(args, "--token"), sleeper.pid)}\n`);
      proc.write("ping\n");
      await waitFor(() => received.length === 1);
      proc.kill();
      expect(await proc.exited).toBe("the macOS desk helper was stopped");
      await waitFor(() => closed);
      expect(sleeper.killed).toBe(false);
      expect(sleeper.exitCode).toBeNull();
      // A second kill is harmless.
      proc.kill();
    } finally {
      sleeper.kill();
    }
  });

  it("does not signal anything when killed before the helper connected", async () => {
    const proc = spawnHelperApp("/Apps/Helper.app", {
      launch: recordingLauncher().launch,
      tempDir: scratch,
    })();
    proc.kill();
    expect(await proc.exited).toBe("the macOS desk helper was stopped");
  });
});

describe("launchServicesLauncher", () => {
  it("runs the opener with -n -g and the helper arguments", async () => {
    const out = join(scratch, "argv.txt");
    const opener = join(scratch, "fake-open.sh");
    writeFileSync(
      opener,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${out}'\necho 'opened' >&2\nexit 3\n`,
    );
    chmodSync(opener, 0o755);
    const run = launchServicesLauncher(opener)("/Apps/My Helper.app", [
      "--socket",
      "/s",
    ]);
    expect(await run.exitCode).toBe(3);
    expect((await run.stderr).trim()).toBe("opened");
    expect(await Bun.file(out).text()).toBe(
      "-W\n-n\n-g\n/Apps/My Helper.app\n--args\n--socket\n/s\n",
    );
  });
});

describe("helperAppPath", () => {
  it("is null without a package root or a built helper", () => {
    expect(helperAppPath(null)).toBeNull();
    expect(helperAppPath(scratch)).toBeNull();
  });

  it("finds the bundle and makes its executable runnable", () => {
    const app = join(scratch, "bin", HELPER_APP_NAME);
    const exe = join(app, "Contents", "MacOS", HELPER_EXECUTABLE);
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "#!/bin/sh\n");
    chmodSync(exe, 0o644);
    expect(helperAppPath(scratch)).toBe(app);
    expect(statSync(exe).mode & 0o555).toBe(0o555);
    // Already executable: left as it is.
    expect(helperAppPath(scratch)).toBe(app);
  });
});

describe("LineSplitter", () => {
  it("splits on newlines across chunk borders and skips blank lines", () => {
    const s = new LineSplitter(1024);
    const enc = new TextEncoder();
    expect(s.push(enc.encode('{"a":1}\n{"b"'))).toEqual(['{"a":1}']);
    expect(s.push(enc.encode(":2}\n\n  \n"))).toEqual(['{"b":2}']);
    expect(s.push(enc.encode('{"c":3}'))).toEqual([]);
    expect(s.push(enc.encode("\n"))).toEqual(['{"c":3}']);
  });

  it("throws when a line grows past the limit", () => {
    const s = new LineSplitter(8);
    expect(() => s.push(new TextEncoder().encode("0123456789"))).toThrow(
      "oversized line",
    );
  });
});
