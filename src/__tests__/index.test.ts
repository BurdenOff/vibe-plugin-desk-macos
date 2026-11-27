import { describe, expect, it } from "bun:test";

import type {
  HostServices,
  ProfileContext,
} from "@vibecontrols/plugin-sdk/contract";

import createPluginDefault, {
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

function host() {
  const providers = new Map<string, unknown>();
  const h: HostServices = {
    serviceRegistry: {
      registerProvider: (_type, provider, name) =>
        void providers.set(name, provider),
    },
  };
  return { h, providers };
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

  it("looks for the default helper in the package on macOS", async () => {
    const { h, providers } = host();
    const p = createDeskMacosPlugin(ctx, { platform: "darwin" });
    await p.onServerStart?.(undefined, h);
    expect(providers.size).toBe(0);
  });
});
