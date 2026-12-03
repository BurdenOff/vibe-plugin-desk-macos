# @vibecontrols/vibe-plugin-desk-macos

The macOS provider for BotManor Stewards desks (BOFF-16565). It puts the person's own Mac behind the common desk API of [`@vibecontrols/vibe-plugin-desk`](https://github.com/Algoshred/vibe-plugin-desk). No public tunnel is needed: actions reach the Mac over the agent's outbound command channel (BOFF-16560).

Install it next to the desk meta plugin. The meta enforces fencing, idempotency, timeouts, local consent, the app allow list, the one-Steward-at-a-time rule and the kill switch (BOFF-16567). This plugin does the macOS work.

## Not on by default

- The agent loads a desk plugin only with a valid release signature (BOFF-16561). Until this package is released and signed with a key in the agent's trust root, the agent refuses it.
- The desk meta does not list it as a default provider. A person installs it on purpose.
- The package is published for macOS only (`os: ["darwin"]`). Loaded on another OS anyway, it registers nothing.

## Actions

| Action         | macOS API                                                                                                                                                               | Permission       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| `screenshot`   | ScreenCaptureKit (`SCScreenshotManager`), main display. The indicator is left out of the image.                                                                         | Screen Recording |
| `snapshot`     | Accessibility tree of the app in front (`AXUIElement`), each node with a ref (`e1`, `e2`, ...). Secure text fields are marked `secure` and their values are never read. | Accessibility    |
| `click`        | `AXPress` on a ref when it is a single left click, otherwise `CGEvent` mouse events at the ref's centre or the point.                                                   | Accessibility    |
| `type`         | `CGEvent` Unicode key events, after focusing a ref if one is given.                                                                                                     | Accessibility    |
| `key`          | `CGEvent` key events, with `cmd`, `shift`, `alt`/`option`, `ctrl` modifiers.                                                                                            | Accessibility    |
| `scroll`       | `CGEvent` scroll wheel, over a ref or point if one is given.                                                                                                            | Accessibility    |
| `focus_window` | Activates the app and raises the window whose title contains `title`.                                                                                                   | Accessibility    |

Shell, file, navigation and secret-fill actions are not offered on a person's own Mac. The meta refuses them for this provider.

## Permissions

The helper runs as its own app, "VibeControls Desk Helper" (bundle id `com.vibecontrols.desk-helper`), so macOS lists both permissions under that name and not under the agent's `bun`. Turning one on never gives other Bun programs on the Mac any access.

The first action that needs a permission asks macOS for it once, and macOS shows its own alert ("“VibeControls Desk Helper” would like to control this computer using accessibility features", or "... would like to record this computer's screen and audio") with an "Open System Settings" button. The alert can open behind the app in front. If the permission is still off, the action fails with `DESK_OFFLINE` and a message that names the exact setting, for example:

> macOS has not given VibeControls Desk Helper Accessibility access, so a Steward cannot read or control apps on this Mac. Open System Settings > Privacy & Security > Accessibility, turn on VibeControls Desk Helper, then try again.

After Screen Recording is turned on, macOS offers "Quit & Reopen". Choosing it is safe: the helper exits (a copy that macOS reopens on its own exits at once, because no plugin is on the other end), and the desk starts it again on the next action. Accessibility needs no restart.

Since release 2026.1203.2 the helper is signed with a Developer ID and notarised, so macOS keeps the permissions across updates. Versions before 2026.1203.2 were signed ad hoc and should not be installed. Moving from one of them to a notarised release, macOS still treats the helper as a new app once: System Settings can show the old switch as on while macOS refuses the new build, and turning the switch off and on does not help. The person selects "VibeControls Desk Helper", removes it with the minus button, and allows it again on the next prompt. The failure message says so.

The plugin prompts for a permission at most once every two minutes, so a Steward retrying in a loop cannot stack up alerts. macOS shows its own alert only the first time; on a later prompt the helper opens System Settings at the right pane instead. macOS also adds an app to a privacy list only from the first request of a process, so when a later prompt still finds the permission off (for example after the person removed a stale entry), the desk starts a fresh helper, which puts "VibeControls Desk Helper" back in the pane to turn on. Permission state is re-checked every five seconds, and a permission revoked mid-run is noticed on the next failing call.

## "Steward in control"

While a Steward holds the desk the helper shows a menu bar item ("● Steward <name> in control") and an orange border around every screen. If the helper restarts while a Steward holds the desk, the indicator is shown again before any other call. The desk meta turns it on and off through the `showIndicator` hook; the app allow list reads the app in front through the `activeApp` hook.

The menu bar item has "Stop Steward", and Control-Option-Command-K works from anywhere. The hotkey is a Carbon hot key, which needs no permission, so it works before and after Accessibility is turned on without restarting anything. Both press the desk meta's kill switch (its `desk`/`kill` service): every action in flight is aborted and every approval withdrawn. `vibe desk resume` releases it.

## How it is built

- `src/backend.ts`: the `DeskBackend` (kind `macos`): permission checks, action dispatch, error mapping, safety hooks.
- `src/native.ts`: the `MacNativeBridge` interface, everything the desk asks of macOS.
- `src/helper-bridge.ts`: `MacNativeBridge` over the Swift helper, JSON lines with cancellation, timeouts and crash handling.
- `src/helper-launch.ts`: starts the helper app through LaunchServices (`open -W -n -g`) and talks to it over a Unix socket in a private (0700) directory. The helper proves itself with a random token in its first line; any other connection is dropped, and the socket is removed as soon as the helper is connected. Closing the connection stops the helper. A helper that never connects (one macOS refuses to open, or one that dies at once) counts as a failed start; after three in a row the desk stops trying until the agent restarts, and the error names the last reason.
- `native/DeskHelper`: the Swift helper. `bun run build:helper` builds `bin/VibeControls Desk Helper.app` (universal) on a Mac.
- `scripts/release-build.sh`: the release build command. The release job runs on a GitHub-hosted macOS runner, builds `dist/` and the helper app, signs it with the Developer ID certificate, notarises and staples it (`scripts/macos-notarise.sh`), checks both architectures, the code signature, Gatekeeper and the packed file list, and only then makes the plugin signature (BOFF-16561), so the signature covers the helper.
- Notarisation is mandatory for a release (BOFF-18070). The `notarisation-gate` job in `release.yml` fails the release before the build unless the repository variable `MACOS_NOTARISE` is `true` and all five Apple secrets are set, and `scripts/release-build.sh` refuses an ad-hoc build when it runs under `release.yml`. Only the PR check and local builds sign ad hoc.
- The Apple credentials are the organisation secrets the Electron desktop apps already sign and notarise with: `MAC_CSC_LINK` (base64 `.p12` of "Developer ID Application: Algoshred Technologies Private Limited (2DBS3TWXVK)") and `MAC_CSC_KEY_PASSWORD`, and the App Store Connect API key `APP_STORE_CONNECT_API_KEY_BASE64` (base64 `.p8`), `APP_STORE_CONNECT_KEY_ID` and `APP_STORE_CONNECT_ISSUER_ID`. `release.yml` passes them to the reusable workflow's `APPLE_DEVELOPER_ID_P12`, `APPLE_DEVELOPER_ID_PASSWORD`, `APPLE_NOTARY_KEY`, `APPLE_NOTARY_KEY_ID` and `APPLE_NOTARY_ISSUER_ID` inputs. A rotation keeps these names, so nothing here changes. The expected team `2DBS3TWXVK` is pinned in `scripts/macos-notarise.sh`.
- The macOS runner and this build command are this repository's own change to the vendored ci-workflows callers (`release.yml`, and the `macos-helper` job in `pr-check.yml`). Keep them when re-vendoring. `src/__tests__/release-contract.test.ts` fails `boff sanity`, and with it the release's verify step and the PR check, when either caller loses them, so no release can publish a package without the helper.

The tests run on any OS against a fake native layer (`src/__tests__/fake-native.ts`). They cover the common desk API behind the SDK desk guard, the permission logic, and the helper protocol.

## Verifying on a Mac

These need a real Mac (macOS 14 or later) and are not covered by the tests:

1. `bun run build:helper` builds the universal helper app. Without a Developer ID identity (`MACOS_SIGN_IDENTITY`) it is signed ad hoc, which is fine for local testing; released packages are always notarised. macOS ties an ad-hoc signed app's grants to that exact build, so a person turns the permissions on again after each local rebuild. See `platform/context/automation/fluidgrids-rpa/MACOS_SIGNING_AND_NOTARISATION.md` in algoshred/dev for what macOS does without notarisation and the steps to add it.
2. System Settings lists "VibeControls Desk Helper", not `bun`, under Accessibility and Screen & System Audio Recording.
3. First action: the Accessibility and Screen Recording prompts appear and the failure message names the right pane. On macOS 15 the pane is "Screen & System Audio Recording".
4. A native app task (for example: focus Notes, click a note, type text) runs from a Steward through the agent with no public tunnel.
5. Snapshots never contain the value of a password field.
6. The indicator appears and disappears, and is not in screenshots.
7. Kill switch: "Stop Steward", the hotkey and `vibe desk kill` each stop an action in flight.

## Known gaps

- The Gatekeeper check of a quarantined copy was run with a simulated quarantine attribute on an Intel EC2 Mac. Apple silicon and MDM-managed Macs have not been checked yet.
- Snapshots cover the app in front only, capped at 2,000 nodes and depth 12.
- Screenshots cover the main display only.

## Licence

MIT
