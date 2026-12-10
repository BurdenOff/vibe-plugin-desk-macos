/**
 * @vibecontrols/vibe-plugin-desk-macos
 *
 * The macOS provider for BotManor Stewards desks (BOFF-16565). It registers
 * a `DeskBackend` under the `desk` provider type, so the desk meta
 * (`@vibecontrols/vibe-plugin-desk`) can route a Steward's actions to the
 * person's own Mac. The meta enforces fencing, idempotency, timeouts, local
 * consent, the app allow list and the kill switch; this plugin does the
 * macOS work:
 *
 *   - input and snapshots with the Accessibility API (AXUIElement, CGEvent);
 *   - screenshots with ScreenCaptureKit;
 *   - the "Steward in control" indicator (menu bar item and screen border);
 *   - the macOS permission prompts (Accessibility, Screen Recording);
 *   - desk contract v3 (P2-05m, `v3.ts`): `ax` selectors, find, get, the AX
 *     actions (AXPress, AXValue), windows, open and close app, highlight,
 *     tree snapshots and the session report.
 *
 * The macOS calls run in "bin/VibeControls Desk Helper.app", a Swift app
 * shipped in the package (`native/DeskHelper`). It is opened through
 * LaunchServices on the first action, so macOS lists its permissions under
 * its own name (BOFF-17995), and it talks to the plugin over a private Unix
 * socket (`helper-launch.ts`).
 *
 * Desk plugins load only with a valid release signature (BOFF-16561): the
 * agent refuses this package until it is signed with a key in the agent's
 * trust root, and it is not a default provider of the desk meta. On any OS
 * other than macOS the plugin loads but registers no desk.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  HostServices,
  PluginStopContext,
  ProfileContext,
  VibePlugin,
  VibePluginFactory,
} from "@vibecontrols/plugin-sdk/contract";
import { createLifecycleHooks } from "@vibecontrols/plugin-sdk/lifecycle";
import { BoundLogger } from "@vibecontrols/plugin-sdk/log";

import { MacDeskBackend } from "./backend.js";
import { createHelperBridge } from "./helper-bridge.js";
import {
  HELPER_APP_NAME,
  helperAppPath,
  spawnHelperApp,
} from "./helper-launch.js";
import type { MacNativeBridge } from "./native.js";

const PLUGIN_NAME = "desk-macos";
const PLUGIN_PACKAGE_NAME = "@vibecontrols/vibe-plugin-desk-macos";

/** The provider type the `vibe-plugin-desk` meta routes to. */
export const DESK_PROVIDER_TYPE = "desk";

/** The package root (the directory holding this package's package.json). */
function packageRoot(): string | null {
  try {
    let dir = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 10 && dir && dir !== dirname(dir); i++) {
      const pkgPath = joinPath(dir, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
            name?: string;
          };
          if (pkg.name === PLUGIN_PACKAGE_NAME) return dir;
        } catch {
          /* malformed package.json: keep walking up */
        }
      }
      dir = dirname(dir);
    }
  } catch {
    /* fall through */
  }
  return null;
}

function getPluginVersion(root: string | null): string {
  if (!root) return "0.0.0";
  try {
    const pkg = JSON.parse(
      readFileSync(joinPath(root, "package.json"), "utf8"),
    ) as {
      version?: string;
    };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const ROOT = packageRoot();
const PLUGIN_VERSION = getPluginVersion(ROOT);

/** Where the packaged helper app lives, or null when it is not there. */
export function helperPath(root: string | null = ROOT): string | null {
  return helperAppPath(root);
}

/** The desk meta's `desk`/`kill` service (vibe-plugin-desk, BOFF-16567). */
interface DeskKillService {
  kill(source: string): void;
}

export interface DeskMacosPluginOptions {
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /**
   * Defaults to the packaged Swift helper. `onKill` is called when the
   * person presses "Stop Steward" in the menu bar or the hotkey.
   */
  createNative?: (onKill: (source: string) => void) => MacNativeBridge | null;
}

/** The packaged helper app, or null when the package has none. */
export function createDefaultNative(
  onKill: (source: string) => void,
  onWarning: (message: string) => void,
  root: string | null = ROOT,
): MacNativeBridge | null {
  const path = helperPath(root);
  return path
    ? createHelperBridge(spawnHelperApp(path), {
        onEvent: (event) => {
          if (event.event === "kill") onKill(event.source);
          else onWarning(event.message);
        },
      })
    : null;
}

export function createDeskMacosPlugin(
  ctx: ProfileContext,
  options: DeskMacosPluginOptions = {},
): VibePlugin {
  const log = new BoundLogger(ctx.logger, PLUGIN_NAME);
  const platform = options.platform ?? process.platform;
  let backend: MacDeskBackend | null = null;

  const lifecycle = createLifecycleHooks({
    name: PLUGIN_NAME,
    telemetryEventName: "desk.macos.ready",
    onInit: async (hostServices: HostServices) => {
      if (platform !== "darwin") {
        log.warn(
          `the macOS desk runs only on macOS; nothing registered on ${platform}`,
        );
        return;
      }
      // The menu bar item and hotkey press the desk meta's kill switch.
      const onKill = (source: string) => {
        const kill =
          hostServices.serviceRegistry?.getService?.<DeskKillService>(
            "desk",
            "kill",
          );
        if (!kill) {
          log.error(
            "Stop Steward was pressed but the desk plugin is not loaded; run `vibe desk kill`",
          );
          return;
        }
        log.warn(`Stop Steward pressed on this Mac (${source})`);
        kill.kill(`macos-${source}`);
      };
      const native = options.createNative
        ? options.createNative(onKill)
        : createDefaultNative(onKill, (message) =>
            log.warn(`macOS desk helper: ${message}`),
          );
      if (!native) {
        log.error(
          `the macOS desk helper (bin/${HELPER_APP_NAME}) is missing from the package`,
        );
        return;
      }
      backend = new MacDeskBackend(native, { onWarn: (m) => log.warn(m) });
      hostServices.serviceRegistry?.registerProvider?.(
        DESK_PROVIDER_TYPE,
        backend,
        PLUGIN_NAME,
      );
      log.info("macOS desk ready");
    },
    onShutdown: async (context?: PluginStopContext) => {
      const current = backend;
      backend = null;
      await current?.close();
      log.info(`macOS desk stopped (${context?.reason ?? "shutdown"})`);
    },
  });

  return {
    name: PLUGIN_NAME,
    version: PLUGIN_VERSION,
    description:
      "macOS desk for BotManor Stewards: the person's own Mac, with their consent",
    tags: ["backend", "integration"],
    capabilities: {
      // The helper app is opened with /usr/bin/open.
      subprocess: true,
      audit: true,
      telemetry: true,
    },
    onServerStart: lifecycle.onServerStart,
    onServerStop: lifecycle.onServerStop,
  };
}

export const createPlugin: VibePluginFactory = (
  ctx: ProfileContext,
): VibePlugin => createDeskMacosPlugin(ctx);

export default createPlugin;

export {
  MAC_ACTIONS,
  MAC_V2_ACTIONS,
  MacDeskBackend,
  permissionMessage,
  REQUIRED_PERMISSIONS,
} from "./backend.js";
export {
  MAC_SELECTOR_PLATFORMS,
  MAC_TARGET_KINDS,
  MAC_V3_ACTIONS,
  MAC_V3_LIMITS,
  type MacTreeNode,
  type MacV3Action,
} from "./v3.js";
export {
  createHelperBridge,
  type HelperProcess,
  HELPER_LIMITS,
} from "./helper-bridge.js";
export {
  HELPER_APP_NAME,
  HELPER_EXECUTABLE,
  LAUNCH_LIMITS,
  spawnHelperApp,
} from "./helper-launch.js";
export {
  type MacAppInfo,
  type MacIndicatorState,
  type MacNativeBridge,
  MacNativeError,
  type MacPermission,
  type MacPermissions,
  type MacPickPointOptions,
  type MacRecordingState,
  MAC_V3_METHODS,
  type MacV3Method,
  type MacViewerKind,
  type MacViewingState,
  type RequestPermissionsOptions,
  type TypeCallOptions,
} from "./native.js";
