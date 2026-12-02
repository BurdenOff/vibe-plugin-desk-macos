import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  HostServices,
  ProfileContext,
} from "@vibecontrols/plugin-sdk/contract";

import createPluginDefault, {
  createDefaultNative,
  createDeskMacosPlugin,
  createPlugin,
  helperPath,
  MacDeskBackend,
} from "../index.js";
import { FakeMacNative } from "./fake-native.js";

const ctx = {
  name: "default",
  dataDir: "/tmp/desk-macos-test",
} as ProfileContext;

function host(withDesk = true) {
  const providers = new Map<string, unknown>();
  const kills: string[] = [];
  const kill = { kill: (source: string) => void kills.push(source) };
  const h: HostServices = {
    serviceRegistry: {
      registerProvider: (_type, provider, name) =>
        void providers.set(name, provider),
      getService: <T>(plugin: string, name: string) =>
        // The test registry holds only the desk meta's kill service.
        (withDesk && plugin === "desk" && name === "kill"
          ? kill
          : undefined) as T,
    },
  };
  return { h, providers, kills };
}

describe("desk-macos plugin", () => {
  it("exports the factory both ways and declares its capabilities", () => {
    expect(createPluginDefault).toBe(createPlugin);
    const p = createPlugin(ctx);
    expect(p.name).toBe("desk-macos");
    expect(p.capabilities).toMatchObject({ subprocess: true });
  });

  it("registers nothing outside macOS", async () => {
    const { h, providers } = host();
    const p = createDeskMacosPlugin(ctx, {
      platform: "linux",
      createNative: () => new FakeMacNative(),
    });
    await p.onServerStart?.(undefined, h);
    expect(providers.size).toBe(0);
    await p.onServerStop?.();
  });

  it("registers the macOS desk on macOS and closes it on stop", async () => {
    const { h, providers } = host();
    const native = new FakeMacNative();
    const p = createDeskMacosPlugin(ctx, {
      platform: "darwin",
      createNative: () => native,
    });
    await p.onServerStart?.(undefined, h);
    expect(providers.get("desk-macos")).toBeInstanceOf(MacDeskBackend);
    await p.onServerStop?.({ reason: "shutdown" });
    expect(native.closed).toBe(true);
  });

  it("presses the desk kill switch when the person stops the Steward on the Mac", async () => {
    let onKill: (source: string) => void = () => undefined;
    const create = (cb: (source: string) => void) => {
      onKill = cb;
      return new FakeMacNative();
    };
    const { h, kills } = host();
    const p = createDeskMacosPlugin(ctx, {
      platform: "darwin",
      createNative: create,
    });
    await p.onServerStart?.(undefined, h);
    onKill("menu");
    expect(kills).toEqual(["macos-menu"]);
    await p.onServerStop?.();

    const lone = host(false);
    const q = createDeskMacosPlugin(ctx, {
      platform: "darwin",
      createNative: create,
    });
    await q.onServerStart?.(undefined, lone.h);
    onKill("hotkey");
    expect(lone.kills).toEqual([]);
    await q.onServerStop?.();
  });

  it("registers nothing when the helper is missing", async () => {
    const { h, providers } = host();
    const p = createDeskMacosPlugin(ctx, {
      platform: "darwin",
      createNative: () => null,
    });
    await p.onServerStart?.(undefined, h);
    expect(providers.size).toBe(0);
    // In this checkout the helper was never built (it builds only on macOS).
    expect(helperPath()).toBeNull();
    expect(helperPath(null)).toBeNull();
    await p.onServerStop?.();
  });

  it("builds the default bridge only when the package has the helper app", async () => {
    const noop = () => undefined;
    expect(createDefaultNative(noop, noop, null)).toBeNull();
    const root = mkdtempSync(join(tmpdir(), "desk-macos-root-"));
    try {
      expect(createDefaultNative(noop, noop, root)).toBeNull();
      const exe = join(
        root,
        "bin",
        "VibeControls Desk Helper.app",
        "Contents",
        "MacOS",
        "vibe-desk-macos-helper",
      );
      mkdirSync(join(exe, ".."), { recursive: true });
      writeFileSync(exe, "");
      // Nothing is launched until the first call.
      const bridge = createDefaultNative(noop, noop, root);
      expect(bridge).not.toBeNull();
      await bridge?.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("looks for the default helper in the package on macOS", async () => {
    const { h, providers } = host();
    const p = createDeskMacosPlugin(ctx, { platform: "darwin" });
    await p.onServerStart?.(undefined, h);
    expect(providers.size).toBe(0);
  });
});
