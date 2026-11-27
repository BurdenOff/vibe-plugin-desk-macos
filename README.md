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

The first action that needs a permission asks macOS for it once: macOS shows its own prompt and System Settings opens at the right pane. If the permission is still off, the action fails with `DESK_OFFLINE` and a message that names the exact setting, for example:

> macOS has not given VibeControls Desk Helper Accessibility access, so a Steward cannot read or control apps on this Mac. Open System Settings > Privacy & Security > Accessibility, turn on VibeControls Desk Helper, then try again.

The plugin does not prompt again in the same agent run. Permission state is re-checked every five seconds, and a permission revoked mid-run is noticed on the next failing call.

## "Steward in control"

While a Steward holds the desk the helper shows a menu bar item ("● Steward <name> in control") and an orange border around every screen. The desk meta turns it on and off through the `showIndicator` hook; the app allow list reads the app in front through the `activeApp` hook.

The menu bar item has "Stop Steward", and Control-Option-Command-K works from anywhere. Both press the desk meta's kill switch (its `desk`/`kill` service): every action in flight is aborted and every approval withdrawn. `vibe desk resume` releases it.

## How it is built

- `src/backend.ts`: the `DeskBackend` (kind `macos`): permission checks, action dispatch, error mapping, safety hooks.
- `src/native.ts`: the `MacNativeBridge` interface, everything the desk asks of macOS.
- `src/helper-bridge.ts`: `MacNativeBridge` over the Swift helper process, JSON lines on stdin/stdout, with cancellation, timeouts and crash handling.
- `native/DeskHelper`: the Swift helper (`vibe-desk-macos-helper`). Build it on a Mac with `bun run build:helper`.

The tests run on any OS against a fake native layer (`src/__tests__/fake-native.ts`). They cover the common desk API behind the SDK desk guard, the permission logic, and the helper protocol.

## Verifying on a Mac

These need a real Mac (macOS 14 or later) and are not covered by the tests:

1. `bun run build:helper` builds a universal binary.
2. Code-sign it with the Developer ID certificate and notarize it. macOS ties the Accessibility and Screen Recording grants to the signed binary, so an unsigned build loses its grants on every rebuild.
3. First action: the Accessibility and Screen Recording prompts appear and the failure message names the right pane. On macOS 15 the pane is "Screen & System Audio Recording".
4. A native app task (for example: focus Notes, click a note, type text) runs from a Steward through the agent with no public tunnel.
5. Snapshots never contain the value of a password field.
6. The indicator appears and disappears, and is not in screenshots.
7. Kill switch: "Stop Steward", the hotkey and `vibe desk kill` each stop an action in flight.

## Known gaps

- The release workflow does not yet build, sign and notarize the helper on a macOS runner.
- Snapshots cover the app in front only, capped at 2,000 nodes and depth 12.
- Screenshots cover the main display only.

## Licence

MIT
