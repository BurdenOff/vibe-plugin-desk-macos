import CoreGraphics
import DeskHelperCore
import XCTest

final class RecorderCoreTests: XCTestCase {
    func testSyntheticEventFiltering() {
        // Real hardware HID event: no marker, pid 0, hidSystemState (1).
        XCTAssertFalse(
            isSyntheticInputEvent(
                userData: 0,
                sourcePid: 0,
                helperPid: 4242,
                sourceStateId: Int64(CGEventSourceStateID.hidSystemState.rawValue)
            )
        )
        // Combined session state with pid 0 and no marker is accepted.
        XCTAssertFalse(
            isSyntheticInputEvent(
                userData: 0,
                sourcePid: 0,
                helperPid: 4242,
                sourceStateId: Int64(CGEventSourceStateID.combinedSessionState.rawValue)
            )
        )
        // Helper's own custom userData marker is always filtered.
        XCTAssertTrue(
            isSyntheticInputEvent(
                userData: helperSyntheticEventMarker,
                sourcePid: 0,
                helperPid: 4242,
                sourceStateId: Int64(CGEventSourceStateID.hidSystemState.rawValue)
            )
        )
        // Helper's own PID is filtered.
        XCTAssertTrue(
            isSyntheticInputEvent(
                userData: 0,
                sourcePid: 4242,
                helperPid: 4242,
                sourceStateId: Int64(CGEventSourceStateID.hidSystemState.rawValue)
            )
        )
        // Any non-zero injecting process PID is filtered.
        XCTAssertTrue(
            isSyntheticInputEvent(
                userData: 0,
                sourcePid: 999,
                helperPid: 4242,
                sourceStateId: Int64(CGEventSourceStateID.combinedSessionState.rawValue)
            )
        )
        // Private synthetic event source state is filtered.
        XCTAssertTrue(
            isSyntheticInputEvent(
                userData: 0,
                sourcePid: 0,
                helperPid: 4242,
                sourceStateId: Int64(CGEventSourceStateID.privateState.rawValue)
            )
        )
        // Anomalous / unknown source states fail closed as synthetic.
        XCTAssertTrue(
            isSyntheticInputEvent(
                userData: 0,
                sourcePid: 0,
                helperPid: 4242,
                sourceStateId: 99
            )
        )
    }

    func testClassifyAxFieldSecretAndRedactionFailClosed() {
        // Authoritative AXSecureTextField role or subrole always returns "secret".
        XCTAssertEqual(
            classifyAxFieldSecret(role: "AXSecureTextField", roleReadable: true, subrole: nil, subroleReadable: true),
            "secret"
        )
        XCTAssertEqual(
            classifyAxFieldSecret(role: "AXTextField", roleReadable: true, subrole: "AXSecureTextField", subroleReadable: true),
            "secret"
        )
        // Even if the other attribute failed to read, AXSecureTextField wins.
        XCTAssertEqual(
            classifyAxFieldSecret(role: "AXSecureTextField", roleReadable: true, subrole: nil, subroleReadable: false),
            "secret"
        )
        XCTAssertEqual(
            classifyAxFieldSecret(role: nil, roleReadable: false, subrole: "AXSecureTextField", subroleReadable: true),
            "secret"
        )
        // Unverifiable AX state fails closed to "unknown", never "plain".
        XCTAssertEqual(
            classifyAxFieldSecret(role: nil, roleReadable: false, subrole: nil, subroleReadable: false),
            "unknown"
        )
        XCTAssertEqual(
            classifyAxFieldSecret(role: "AXTextField", roleReadable: true, subrole: nil, subroleReadable: false),
            "unknown"
        )
        XCTAssertEqual(
            classifyAxFieldSecret(role: "AXUnknown", roleReadable: true, subrole: nil, subroleReadable: true),
            "unknown"
        )
        // Cleanly verified non-secure field returns "plain".
        XCTAssertEqual(
            classifyAxFieldSecret(role: "AXTextField", roleReadable: true, subrole: nil, subroleReadable: true),
            "plain"
        )
        XCTAssertEqual(
            classifyAxFieldSecret(role: "AXTextArea", roleReadable: true, subrole: "AXStandardText", subroleReadable: true),
            "plain"
        )

        // DR10 redaction: both "secret" AND "unknown" MUST be redacted; only "plain" passes through.
        XCTAssertTrue(shouldRedactRecordedText(fieldSecret: "secret"))
        XCTAssertTrue(shouldRedactRecordedText(fieldSecret: "unknown"))
        XCTAssertFalse(shouldRedactRecordedText(fieldSecret: "plain"))
        XCTAssertEqual(redactRecordedTextIfNeeded("hunter2", fieldSecret: "secret"), "*******")
        XCTAssertEqual(redactRecordedTextIfNeeded("abc", fieldSecret: "unknown"), "***")
        XCTAssertEqual(redactRecordedTextIfNeeded("hello", fieldSecret: "plain"), "hello")
    }

    func testCheckedScreenPointGuardsOverflowBeforeConversion() {
        let valid = checkedScreenPoint(x: -120.4, y: 240.6)
        XCTAssertEqual(valid?.x, -120)
        XCTAssertEqual(valid?.y, 241)
        XCTAssertNil(checkedScreenPoint(x: 1e20, y: 0))
        XCTAssertNil(checkedScreenPoint(x: 0, y: -40_000))
        XCTAssertNil(checkedScreenPoint(x: .nan, y: 10))
        XCTAssertNil(checkedScreenPoint(x: 10, y: .infinity))
    }

    func testSanitizeDisplayStringAndUtf16Truncation() {
        let spoofed = "Fluid\u{202E}Grids\u{0007}\u{2066} recording\n"
        XCTAssertTrue(hasUnsafeDisplayChars(spoofed))
        let cleaned = sanitizeDisplayString(spoofed, maxLen: 64)
        XCTAssertEqual(cleaned, "FluidGrids recording")
        XCTAssertFalse(hasUnsafeDisplayChars(cleaned))
        // Surrogate-safe UTF-16 truncation: emoji is 2 UTF-16 code units.
        XCTAssertEqual(truncateUtf16("a😀b", maxUnits: 2), "a")
        XCTAssertEqual(truncateUtf16("a😀b", maxUnits: 3), "a😀")
    }

    func testExpectedWindowBindingParseAndVerify() {
        let parsed = parseExpectedWindowBinding([
            "app": "com.apple.TextEdit",
            "processName": "TextEdit",
            "windowTitle": "notes.txt",
        ])
        XCTAssertEqual(
            parsed,
            ExpectedWindowBinding(app: "com.apple.TextEdit", processName: "TextEdit", windowTitle: "notes.txt")
        )
        // Malformed bindings fail closed to nil (including explicit null windowTitle).
        XCTAssertNil(parseExpectedWindowBinding(["app": "../evil", "processName": "TextEdit"]))
        XCTAssertNil(parseExpectedWindowBinding(["app": "com.apple.TextEdit", "processName": ""]))
        XCTAssertNil(parseExpectedWindowBinding(["app": "com.apple.TextEdit", "processName": "TextEdit", "windowTitle": NSNull()]))
        XCTAssertNil(parseExpectedWindowBinding(["app": "com.apple.TextEdit", "processName": "TextEdit", "windowTitle": "bad\u{202E}title"]))
        XCTAssertNil(parseExpectedWindowBinding("not-a-dict"))

        let binding = parsed!
        XCTAssertEqual(
            verifyExpectedWindow(
                binding: binding,
                bundleId: "com.apple.TextEdit",
                localizedName: "TextEdit",
                executableName: "TextEdit",
                windowTitle: "notes.txt",
                screenLocked: false,
                sessionPresent: true,
                onConsole: true
            ),
            ExpectedWindowVerdict(matches: true, reason: nil)
        )
        // Screen locked refuses fail-closed.
        XCTAssertEqual(
            verifyExpectedWindow(
                binding: binding,
                bundleId: "com.apple.TextEdit",
                localizedName: "TextEdit",
                executableName: "TextEdit",
                windowTitle: "notes.txt",
                screenLocked: true,
                sessionPresent: true,
                onConsole: true
            ),
            ExpectedWindowVerdict(matches: false, reason: "locked")
        )
        // Executable mismatch refuses even if localizedName spoofed "TextEdit".
        XCTAssertFalse(
            verifyExpectedWindow(
                binding: binding,
                bundleId: "com.apple.TextEdit",
                localizedName: "TextEdit",
                executableName: "EvilHelper",
                windowTitle: "notes.txt",
                screenLocked: false,
                sessionPresent: true,
                onConsole: true
            ).matches
        )
        // Missing executableName fails closed (no fallback to localizedName).
        XCTAssertFalse(
            verifyExpectedWindow(
                binding: binding,
                bundleId: "com.apple.TextEdit",
                localizedName: "TextEdit",
                executableName: nil,
                windowTitle: "notes.txt",
                screenLocked: false,
                sessionPresent: true,
                onConsole: true
            ).matches
        )
        // Missing bundleId for a dotted bundle-id binding fails closed (no fallback to display name).
        XCTAssertFalse(
            verifyExpectedWindow(
                binding: binding,
                bundleId: nil,
                localizedName: "com.apple.TextEdit",
                executableName: "TextEdit",
                windowTitle: "notes.txt",
                screenLocked: false,
                sessionPresent: true,
                onConsole: true
            ).matches
        )
        // App mismatch refuses.
        XCTAssertFalse(
            verifyExpectedWindow(
                binding: binding,
                bundleId: "com.apple.Safari",
                localizedName: "Safari",
                executableName: "Safari",
                windowTitle: "notes.txt",
                screenLocked: false,
                sessionPresent: true,
                onConsole: true
            ).matches
        )
        // Window title mismatch refuses.
        XCTAssertFalse(
            verifyExpectedWindow(
                binding: binding,
                bundleId: "com.apple.TextEdit",
                localizedName: "TextEdit",
                executableName: "TextEdit",
                windowTitle: "other.txt",
                screenLocked: false,
                sessionPresent: true,
                onConsole: true
            ).matches
        )
        // Missing windowTitle in binding allows any title when app + processName match.
        let noTitle = ExpectedWindowBinding(app: "com.apple.TextEdit", processName: "TextEdit")
        XCTAssertTrue(
            verifyExpectedWindow(
                binding: noTitle,
                bundleId: "com.apple.TextEdit",
                localizedName: "TextEdit",
                executableName: "TextEdit",
                windowTitle: nil,
                screenLocked: false,
                sessionPresent: true,
                onConsole: true
            ).matches
        )
    }

    func testClassifyRecordedKeyEvent() {
        XCTAssertEqual(
            classifyRecordedKeyEvent(
                keyCode: 1,
                unicodeString: "s",
                hasCommand: true,
                hasControl: false,
                hasOption: false,
                hasShift: false
            ),
            .key(["cmd", "s"])
        )
        XCTAssertEqual(
            classifyRecordedKeyEvent(
                keyCode: 36,
                unicodeString: "\r",
                hasCommand: false,
                hasControl: false,
                hasOption: false,
                hasShift: false
            ),
            .key(["Enter"])
        )
        XCTAssertTrue(isNonCharacterKeyChord(["Enter"]))
        XCTAssertTrue(isNonCharacterKeyChord(["cmd", "Backspace"]))
        XCTAssertFalse(isNonCharacterKeyChord(["cmd", "s"]))
        XCTAssertEqual(
            classifyRecordedKeyEvent(
                keyCode: 0,
                unicodeString: "a",
                hasCommand: false,
                hasControl: false,
                hasOption: false,
                hasShift: false
            ),
            .text("a")
        )
        XCTAssertEqual(
            classifyRecordedKeyEvent(
                keyCode: 0,
                unicodeString: "A",
                hasCommand: false,
                hasControl: false,
                hasOption: false,
                hasShift: true
            ),
            .text("A")
        )
    }
}
