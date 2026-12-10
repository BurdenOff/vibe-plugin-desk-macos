// Pure, testable logic for native macOS recording, click picking, display
// sanitization, and atomic `expectedWindow` enforcement (BOFF-19528).
//
// Lives in `DeskHelperCore` so `swift test` exercises every security invariant
// (synthetic event filtering, fail-closed `AXSecureTextField` classification,
// DR10 text redaction, coordinate range guards, display-string sanitization,
// and `expectedWindow` matching) on CI.

import CoreGraphics
import Foundation

/// Magic marker written to `CGEventField.eventSourceUserData` on every event
/// injected by this helper so `CGEventTap` recording never captures synthetic
/// helper-generated input ("VDHKSYNT").
public let helperSyntheticEventMarker: Int64 = 0x5644_484B_5359_4E54

/// True when a `CGEvent` was synthetically injected or carries an anomalous
/// source state rather than coming from physical local HID hardware.
///
/// Only accepts known hardware-compatible source states (`.hidSystemState` or
/// `.combinedSessionState`) with `sourcePid == 0` and without the helper's
/// synthetic `userData` marker; all other/unknown source states fail closed
/// as synthetic.
public func isSyntheticInputEvent(
    userData: Int64,
    sourcePid: Int64,
    helperPid: Int64,
    sourceStateId: Int64
) -> Bool {
    if userData == helperSyntheticEventMarker { return true }
    if sourcePid == helperPid || sourcePid != 0 { return true }
    let hidState = Int64(CGEventSourceStateID.hidSystemState.rawValue)
    let combinedState = Int64(CGEventSourceStateID.combinedSessionState.rawValue)
    if sourceStateId != hidState && sourceStateId != combinedState { return true }
    return false
}

/// Authoritative password-field classification for recorded text input (DR10).
///
/// Fails closed:
///   - `"secret"` whenever either `AXRole` or `AXSubrole` is `"AXSecureTextField"`;
///   - `"unknown"` whenever role or subrole could not be verified (AX error,
///     non-string attribute, missing role, or `"AXUnknown"`);
///   - `"plain"` only when both attributes were verified cleanly and neither
///     indicates a secure text field.
public func classifyAxFieldSecret(
    role: String?,
    roleReadable: Bool,
    subrole: String?,
    subroleReadable: Bool
) -> String {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        return "secret"
    }
    guard roleReadable, subroleReadable else {
        return "unknown"
    }
    guard let role, !role.isEmpty, role != "AXUnknown" else {
        return "unknown"
    }
    return "plain"
}

/// DR10 fail-closed text redaction: any text input whose password-field
/// classification is not affirmatively `"plain"` (`"secret"` or `"unknown"`)
/// MUST be redacted before leaving the helper over IPC.
public func shouldRedactRecordedText(fieldSecret: String) -> Bool {
    fieldSecret != "plain"
}

/// Redact recorded text when `fieldSecret != "plain"`, preserving only a
/// bounded placeholder string (`"*"` repeated) so raw keystrokes never cross IPC.
public func redactRecordedTextIfNeeded(_ text: String, fieldSecret: String) -> String {
    guard shouldRedactRecordedText(fieldSecret: fieldSecret) else {
        return truncateUtf16(text, maxUnits: 1_000)
    }
    let count = max(1, min(text.utf16.count, 1_000))
    return String(repeating: "*", count: count)
}

/// Validate finite floating-point screen coordinates against the signed
/// 16-bit contract bounds BEFORE converting to `Int` so huge doubles never trap.
public func checkedScreenPoint(x: Double, y: Double) -> (x: Int, y: Int)? {
    guard x.isFinite, y.isFinite else { return nil }
    let rx = x.rounded()
    let ry = y.rounded()
    guard rx >= -32_767.0, rx <= 32_767.0, ry >= -32_767.0, ry <= 32_767.0 else {
        return nil
    }
    return (Int(rx), Int(ry))
}

/// Truncate `value` to at most `maxUnits` UTF-16 code units (matching the
/// JavaScript/TypeScript SDK's `string.length` limits) without splitting a
/// surrogate pair.
public func truncateUtf16(_ value: String, maxUnits: Int) -> String {
    guard maxUnits > 0 else { return "" }
    if value.utf16.count <= maxUnits { return value }
    var units = 0
    var endIndex = value.startIndex
    for index in value.indices {
        let next = value.index(after: index)
        let charUnits = value[index..<next].utf16.count
        if units + charUnits > maxUnits { break }
        units += charUnits
        endIndex = next
    }
    return String(value[..<endIndex])
}

/// True when `scalar` is an ASCII/C1 control character or Unicode bidi
/// override/isolate formatting character that could spoof on-screen labels or
/// window metadata (mirrors `@vibecontrols/plugin-sdk`'s `hasUnsafeDisplayChar`).
public func isUnsafeDisplayScalar(_ scalar: Unicode.Scalar) -> Bool {
    let v = scalar.value
    if v < 0x20 || (v >= 0x7F && v <= 0x9F) { return true }
    if v == 0x061C || v == 0x200E || v == 0x200F { return true }
    if (v >= 0x202A && v <= 0x202E) || (v >= 0x2066 && v <= 0x2069) { return true }
    return false
}

/// True when `value` contains any unsafe control or bidi formatting scalar.
public func hasUnsafeDisplayChars(_ value: String) -> Bool {
    value.unicodeScalars.contains(where: isUnsafeDisplayScalar)
}

/// Strip unsafe control and bidi formatting scalars, trim whitespace, and cap
/// length to `maxUtf16Units` UTF-16 code units.
public func sanitizeDisplayString(_ raw: String, maxLen: Int) -> String {
    let filtered = raw.unicodeScalars.filter { !isUnsafeDisplayScalar($0) }
    let trimmed = String(String.UnicodeScalarView(filtered))
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return truncateUtf16(trimmed, maxUnits: maxLen)
}

// MARK: - Atomic `expectedWindow` binding (P2-17c / BOFF-19528)

public struct ExpectedWindowBinding: Equatable, Sendable {
    public let app: String
    public let processName: String
    public let windowTitle: String?

    public init(app: String, processName: String, windowTitle: String? = nil) {
        self.app = app
        self.processName = processName
        self.windowTitle = windowTitle
    }
}

private func isValidBindingName(_ value: String) -> Bool {
    !value.isEmpty
        && value.utf16.count <= 1_024
        && !value.contains("/")
        && !value.contains("\\")
        && !value.contains("..")
        && !hasUnsafeDisplayChars(value)
}

/// Parse an `expectedWindow` dictionary from a `type` request. Returns `nil`
/// when malformed (including explicit `windowTitle: null`) so the caller fails
/// closed with `UNEXPECTED_WINDOW`.
public func parseExpectedWindowBinding(_ raw: Any?) -> ExpectedWindowBinding? {
    guard let dict = raw as? [String: Any],
          let app = dict["app"] as? String,
          let processName = dict["processName"] as? String,
          isValidBindingName(app),
          isValidBindingName(processName)
    else {
        return nil
    }
    let windowTitle: String?
    if dict.keys.contains("windowTitle") {
        guard let title = dict["windowTitle"] as? String,
              !title.isEmpty,
              title.utf16.count <= 1_024,
              !hasUnsafeDisplayChars(title)
        else {
            return nil
        }
        windowTitle = title
    } else {
        windowTitle = nil
    }
    return ExpectedWindowBinding(app: app, processName: processName, windowTitle: windowTitle)
}

public struct ExpectedWindowVerdict: Equatable, Sendable {
    public let matches: Bool
    public let reason: String?

    public init(matches: Bool, reason: String?) {
        self.matches = matches
        self.reason = reason
    }
}

/// Verify the live frontmost application, focused window title, and Aqua
/// session lock state against `binding`.
///
/// Enforces typed, independent identity checks:
///   - `binding.app` matches `bundleId` when a bundle ID is present (or
///     `localizedName` only when `binding.app` is not a bundle ID / app has no
///     bundle ID);
///   - `binding.processName` matches the executable basename (when present,
///     else `localizedName`) and NEVER matches `bundleId`;
///   - `binding.windowTitle` (when provided) matches the focused window's
///     exact AX title;
///   - fails closed on locked screen, missing/off-console session, or missing
///     foreground process.
public func verifyExpectedWindow(
    binding: ExpectedWindowBinding,
    bundleId: String?,
    localizedName: String?,
    executableName: String?,
    windowTitle: String?,
    screenLocked: Bool,
    sessionPresent: Bool,
    onConsole: Bool
) -> ExpectedWindowVerdict {
    if !sessionPresent {
        return ExpectedWindowVerdict(matches: false, reason: "no_session")
    }
    if !onConsole {
        return ExpectedWindowVerdict(matches: false, reason: "not_on_console")
    }
    if screenLocked {
        return ExpectedWindowVerdict(matches: false, reason: "locked")
    }
    let norm: (String?) -> String? = { value in
        guard let value else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return trimmed.isEmpty ? nil : trimmed
    }
    guard let expectedApp = norm(binding.app), let expectedProc = norm(binding.processName) else {
        return ExpectedWindowVerdict(matches: false, reason: "window_mismatch")
    }

    let actualBundle = norm(bundleId)
    let actualLocalized = norm(localizedName)
    let actualExec = norm(executableName)

    // Strict typed identity matching without cross-type fallbacks (M1):
    // - Dotted bundle-id bindings MUST match `bundleId` (fail closed if bundleId absent).
    // - Non-dotted app bindings match `bundleId` or `localizedName`.
    // - `processName` MUST match `executableName` (fail closed if executableName absent).
    let appMatches: Bool
    if expectedApp.contains(".") {
        appMatches = actualBundle != nil && actualBundle == expectedApp
    } else {
        appMatches = (actualBundle != nil && actualBundle == expectedApp)
            || (actualLocalized != nil && actualLocalized == expectedApp)
    }
    if !appMatches {
        return ExpectedWindowVerdict(matches: false, reason: "window_mismatch")
    }

    guard let actualExec, actualExec == expectedProc else {
        return ExpectedWindowVerdict(matches: false, reason: "window_mismatch")
    }

    if let expectedTitle = binding.windowTitle {
        guard let actualTitle = windowTitle, actualTitle == expectedTitle else {
            return ExpectedWindowVerdict(matches: false, reason: "window_mismatch")
        }
    }
    return ExpectedWindowVerdict(matches: true, reason: nil)
}

// MARK: - Keyboard event classification for native recording

public enum RecordedKeyClassification: Equatable, Sendable {
    case key([String])
    case text(String)
}

private let specialKeyCodeNames: [UInt16: String] = [
    36: "Enter",
    76: "Enter",
    48: "Tab",
    53: "Escape",
    51: "Backspace",
    117: "ForwardDelete",
    115: "Home",
    119: "End",
    116: "PageUp",
    121: "PageDown",
    123: "ArrowLeft",
    124: "ArrowRight",
    125: "ArrowDown",
    126: "ArrowUp",
    122: "F1",
    120: "F2",
    99: "F3",
    118: "F4",
    96: "F5",
    97: "F6",
    98: "F7",
    100: "F8",
    101: "F9",
    109: "F10",
    103: "F11",
    111: "F12",
]

private let nonCharacterKeyNames: Set<String> = Set(specialKeyCodeNames.values)

/// True when every non-modifier key in `keys` is a special navigation/control
/// key (never a printable character that could leak password content).
public func isNonCharacterKeyChord(_ keys: [String]) -> Bool {
    let modifiers: Set<String> = ["ctrl", "alt", "shift", "cmd"]
    let nonMods = keys.filter { !modifiers.contains($0) }
    return !nonMods.isEmpty && nonMods.allSatisfy { nonCharacterKeyNames.contains($0) }
}

private let shortcutKeyCodeNames: [UInt16: String] = [
    0: "a", 1: "s", 2: "d", 3: "f", 4: "h", 5: "g", 6: "z", 7: "x", 8: "c", 9: "v",
    11: "b", 12: "q", 13: "w", 14: "e", 15: "r", 16: "y", 17: "t", 18: "1", 19: "2",
    20: "3", 21: "4", 22: "6", 23: "5", 24: "=", 25: "9", 26: "7", 27: "-", 28: "8",
    29: "0", 30: "]", 31: "o", 32: "u", 33: "[", 34: "i", 35: "p", 37: "l", 38: "j",
    39: "'", 40: "k", 41: ";", 42: "\\", 43: ",", 44: "/", 45: "n", 46: "m", 47: ".",
    49: "Space", 50: "`",
]

/// Classify a macOS keyDown event as either a logical `key` chord (special key
/// or Command/Control shortcut) or printable `text`. Returns `nil` for bare
/// modifier keys or non-printable control characters without a logical name.
public func classifyRecordedKeyEvent(
    keyCode: UInt16,
    unicodeString: String,
    hasCommand: Bool,
    hasControl: Bool,
    hasOption: Bool,
    hasShift: Bool
) -> RecordedKeyClassification? {
    var mods: [String] = []
    if hasControl { mods.append("ctrl") }
    if hasOption { mods.append("alt") }
    if hasShift { mods.append("shift") }
    if hasCommand { mods.append("cmd") }

    if let special = specialKeyCodeNames[keyCode] {
        return .key(mods + [special])
    }

    if hasCommand || hasControl {
        if let mapped = shortcutKeyCodeNames[keyCode] {
            return .key(mods + [mapped])
        }
        let cleaned = unicodeString.unicodeScalars.filter {
            !isUnsafeDisplayScalar($0) && !($0.value >= 0xF700 && $0.value <= 0xF8FF)
        }
        let fallback = String(String.UnicodeScalarView(cleaned)).lowercased()
        if !fallback.isEmpty && fallback.utf16.count <= 32 {
            return .key(mods + [fallback])
        }
        return nil
    }

    // Printable text (including Option-composed characters like accented letters).
    let printableScalars = unicodeString.unicodeScalars.filter { scalar in
        !isUnsafeDisplayScalar(scalar) && !(scalar.value >= 0xF700 && scalar.value <= 0xF8FF)
    }
    let text = String(String.UnicodeScalarView(printableScalars))
    if !text.isEmpty {
        return .text(truncateUtf16(text, maxUnits: 1_000))
    }
    if hasOption, let mapped = shortcutKeyCodeNames[keyCode] {
        return .key(mods + [mapped])
    }
    return nil
}
