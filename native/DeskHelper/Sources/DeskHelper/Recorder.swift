// Native macOS recording (`record_start` / `record_stop`), click-swallowing
// `pick_point`, and atomic `expectedWindow` verification (BOFF-19528).

import AppKit
import ApplicationServices
import Carbon.HIToolbox
import DeskHelperCore
import Foundation

// MARK: - Queues & Capture-Time Formatting

private let recordQueue = DispatchQueue(label: "vibe.desk.helper.record")
private let asyncReplyQueue = DispatchQueue(label: "vibe.desk.helper.reply")

/// Dedicated ISO-8601 formatter used strictly on `recordQueue`.
private let recordIsoFormatter: ISO8601DateFormatter = {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter
}()

private func formatIsoTimestamp(_ date: Date) -> String {
    recordIsoFormatter.string(from: date)
}

/// Reply off the main run loop and off CGEventTap callbacks so socket
/// backpressure never stalls input taps or UI teardown (M2).
func replyAsync(_ id: Int, _ result: Result<Any?, HelperError>) {
    asyncReplyQueue.async {
        reply(id, result)
    }
}

// MARK: - Helper-Driven Activation Tracking (M3)

private final class HelperActivationTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var activations: [pid_t: Date] = [:]
    private let windowSeconds: TimeInterval = 0.75

    func mark(pid: pid_t) {
        guard pid > 0 else { return }
        let now = Date()
        lock.lock()
        activations = activations.filter { now.timeIntervalSince($0.value) <= windowSeconds }
        activations[pid] = now
        lock.unlock()
    }

    func wasRecentlyActivated(pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        let now = Date()
        lock.lock()
        defer { lock.unlock() }
        activations = activations.filter { now.timeIntervalSince($0.value) <= windowSeconds }
        guard let ts = activations[pid] else { return false }
        return now.timeIntervalSince(ts) <= windowSeconds
    }
}

private let helperActivations = HelperActivationTracker()

func markHelperActivation(pid: pid_t) {
    helperActivations.mark(pid: pid)
}

// MARK: - Local Kill-Switch Epoch (M3)

private final class KillEpochTracker: @unchecked Sendable {
    private let lock = NSLock()
    private var epoch: UInt64 = 0

    func current() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return epoch
    }

    @discardableResult
    func bump() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        epoch &+= 1
        return epoch
    }
}

private let killEpochs = KillEpochTracker()

func currentKillEpoch() -> UInt64 {
    killEpochs.current()
}

@discardableResult
func bumpKillEpoch() -> UInt64 {
    killEpochs.bump()
}

// MARK: - Authoritative AX Classification & Expected Window Verification

/// Capture-time authoritative AX check on the currently focused UI element of
/// `frontPid` (DR10 / H1). Uses a per-application `AXUIElement` with a short
/// 50 ms messaging timeout (never mutating the system-wide AX timeout) so
/// classification is bound to the exact event at capture time and fails closed
/// to `"secret"` on `AXSecureTextField` or `"unknown"` when unverifiable.
func classifyFocusedFieldSecretAtCapture(frontPid: pid_t) -> String {
    guard frontPid > 0, frontPid != helperPid else { return "unknown" }
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == frontPid else {
        return "unknown"
    }
    let appElement = AXUIElementCreateApplication(frontPid)
    AXUIElementSetMessagingTimeout(appElement, 0.05)
    var focusedRaw: AnyObject?
    let focusedStatus = AXUIElementCopyAttributeValue(
        appElement,
        kAXFocusedUIElementAttribute as CFString,
        &focusedRaw
    )
    guard focusedStatus == .success,
          let raw = focusedRaw,
          CFGetTypeID(raw) == AXUIElementGetTypeID()
    else {
        return "unknown"
    }
    let element = raw as! AXUIElement
    guard pidOf(element) == frontPid else {
        return "unknown"
    }
    AXUIElementSetMessagingTimeout(element, 0.05)

    var roleRaw: AnyObject?
    let roleStatus = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleRaw)
    let role = (roleStatus == .success) ? (roleRaw as? String) : nil
    let roleReadable = roleStatus == .success && role != nil

    var subroleRaw: AnyObject?
    let subroleStatus = AXUIElementCopyAttributeValue(element, kAXSubroleAttribute as CFString, &subroleRaw)
    let subrole = (subroleStatus == .success) ? (subroleRaw as? String) : nil
    let subroleReadable =
        (subroleStatus == .success && subrole != nil)
        || subroleStatus == .attributeUnsupported
        || subroleStatus == .noValue

    // Confirm foreground process AND focused AXUIElement identity did not shift
    // during classification (DR10 / H1: prevents same-process plain->secure race).
    guard NSWorkspace.shared.frontmostApplication?.processIdentifier == frontPid else {
        return "unknown"
    }
    var focusedAfterRaw: AnyObject?
    let afterStatus = AXUIElementCopyAttributeValue(
        appElement,
        kAXFocusedUIElementAttribute as CFString,
        &focusedAfterRaw
    )
    guard afterStatus == .success,
          let afterRaw = focusedAfterRaw,
          CFGetTypeID(afterRaw) == AXUIElementGetTypeID(),
          CFEqual(element, afterRaw as! AXUIElement),
          pidOf(afterRaw as! AXUIElement) == frontPid
    else {
        return "unknown"
    }
    return classifyAxFieldSecret(
        role: role,
        roleReadable: roleReadable,
        subrole: subrole,
        subroleReadable: subroleReadable
    )
}

/// Read the focused AX window element of `app`, or nil when unreadable.
func focusedWindowElement(of app: NSRunningApplication) -> AXUIElement? {
    let ax = axApp(app)
    var focusedRaw: AnyObject?
    guard AXUIElementCopyAttributeValue(ax, kAXFocusedWindowAttribute as CFString, &focusedRaw) == .success,
          let raw = focusedRaw,
          CFGetTypeID(raw) == AXUIElementGetTypeID()
    else {
        return nil
    }
    let window = raw as! AXUIElement
    AXUIElementSetMessagingTimeout(window, 0.5)
    return window
}

/// Read the focused AX window title of `app`, or nil when unreadable.
func focusedWindowTitle(of app: NSRunningApplication) -> String? {
    guard let window = focusedWindowElement(of: app) else { return nil }
    return stringAttribute(window, kAXTitleAttribute)
}

/// Pinned live identity of a verified `expectedWindow`: requires BOTH a live
/// `pid_t` AND a non-nil `CGWindowID` (never degrading to PID-only pinning, H2).
struct VerifiedExpectedWindow: Equatable {
    let pid: pid_t
    let windowID: CGWindowID
}

/// Non-blocking WindowServer check that `windowID` is currently the topmost
/// visible window owned by `pid` across standard AND floating-panel layers
/// (`layer >= 0`), so a same-process floating panel taking focus cannot slip
/// past the gate (H2 / M1).
private func isWindowTopmostForPid(windowID: CGWindowID, pid: pid_t) -> Bool {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return false
    }
    for info in list {
        guard let ownerPid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              ownerPid == pid,
              let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue,
              layer >= 0,
              let winNum = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value
        else { continue }
        if let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0 { continue }
        return winNum == windowID
    }
    return false
}

/// Final gate immediately before `CGEvent.postToPid`: re-verifies cancellation,
/// unlocked Aqua session, foreground PID, keyboard-focused AX window ID, and
/// WindowServer topmost ordering across standard + floating panel layers (H2 / M1).
func verifyLiveBeforePost(_ pinned: VerifiedExpectedWindow) throws {
    try checkCancelled()
    let sess = sessionState()
    if !sess.present || !sess.onConsole || sess.locked {
        throw HelperError(
            code: "UNEXPECTED_WINDOW",
            message: "screen is locked or session is not active; refusing to type",
            detail: ["reason": sess.locked ? "locked" : (sess.present ? "not_on_console" : "no_session")]
        )
    }
    guard let front = NSWorkspace.shared.frontmostApplication,
          front.processIdentifier == pinned.pid,
          let focusedWin = focusedWindowElement(of: front),
          axWindowID(focusedWin) == pinned.windowID,
          isWindowTopmostForPid(windowID: pinned.windowID, pid: pinned.pid)
    else {
        throw HelperError(
            code: "UNEXPECTED_WINDOW",
            message: "frontmost window changed immediately before typing; refusing to type",
            detail: ["reason": "window_mismatch"]
        )
    }
    try checkCancelled()
}

/// Atomically verify the live frontmost application, focused AX window
/// (non-nil `CGWindowID` and exact title), WindowServer topmost ordering, and
/// `CGSessionCopyCurrentDictionary` screen-lock state against `binding`.
@discardableResult
func requireExpectedWindow(
    _ binding: ExpectedWindowBinding,
    wait: TimeInterval = 0,
    pinned: VerifiedExpectedWindow? = nil
) throws -> VerifiedExpectedWindow {
    let deadline = Date().addingTimeInterval(wait)
    while true {
        try checkCancelled()
        let sess = sessionState()
        if !sess.present || !sess.onConsole || sess.locked {
            throw HelperError(
                code: "UNEXPECTED_WINDOW",
                message: "screen is locked or session is not active; refusing to type",
                detail: ["reason": sess.locked ? "locked" : (sess.present ? "not_on_console" : "no_session")]
            )
        }
        let front = NSWorkspace.shared.frontmostApplication
        let effectiveFront = (front?.processIdentifier == helperPid) ? nil : front
        let frontPid = effectiveFront?.processIdentifier ?? 0
        let focusedWin = effectiveFront.flatMap { focusedWindowElement(of: $0) }
        let currentWinID = focusedWin.flatMap { axWindowID($0) }
        // Read windowTitle as the LAST AX read so no subsequent blocking AX
        // lookup can leave a stale title accepted (M1).
        let title: String? = (binding.windowTitle != nil)
            ? focusedWin.flatMap { stringAttribute($0, kAXTitleAttribute) }
            : nil
        try checkCancelled()

        // Non-blocking WindowServer & focused-window re-check after title read (H2 / M1).
        let liveSess = sessionState()
        let liveFront = NSWorkspace.shared.frontmostApplication
        let liveFrontPid = liveFront?.processIdentifier ?? 0
        let liveFocusedWinID = liveFront.flatMap { focusedWindowElement(of: $0) }.flatMap { axWindowID($0) }

        let verdict = verifyExpectedWindow(
            binding: binding,
            bundleId: effectiveFront?.bundleIdentifier,
            localizedName: effectiveFront?.localizedName,
            executableName: effectiveFront?.executableURL?.lastPathComponent,
            windowTitle: title,
            screenLocked: liveSess.locked,
            sessionPresent: liveSess.present,
            onConsole: liveSess.onConsole
        )

        if let currentWinID,
           verdict.matches,
           frontPid > 0,
           liveFrontPid == frontPid,
           liveFocusedWinID == currentWinID,
           isWindowTopmostForPid(windowID: currentWinID, pid: frontPid),
           (pinned == nil || (pinned!.pid == frontPid && pinned!.windowID == currentWinID))
        {
            return VerifiedExpectedWindow(pid: frontPid, windowID: currentWinID)
        }
        if Date() >= deadline {
            throw HelperError(
                code: "UNEXPECTED_WINDOW",
                message: "frontmost window does not match expectedWindow; refusing to type",
                detail: ["reason": verdict.reason ?? "window_mismatch"]
            )
        }
        Thread.sleep(forTimeInterval: 0.025)
    }
}

// MARK: - Immutable Sendable Snapshots for Recorder Queue (M5)

private struct RecordedPointerSnapshot: Sendable {
    let generation: UInt64
    let x: Int
    let y: Int
    let button: String
    let count: Int
    let capturedAt: Date
}

private enum RecordedKeyPayload: Sendable {
    case key([String])
    case text(redactedText: String, fieldSecret: String)
}

private struct RecordedKeySnapshot: Sendable {
    let generation: UInt64
    let payload: RecordedKeyPayload
    let capturedAt: Date
}

private struct RecordedWindowSnapshot: Sendable {
    let generation: UInt64
    let pid: pid_t
    let rawAppId: String
    let rawProc: String?
    let capturedAt: Date
}

// MARK: - Native Input Recorder (`record_start` / `record_stop`)

final class InputRecorder: @unchecked Sendable {
    private static let maxPendingEvents = 64

    private let stateLock = NSLock()
    private var _active = false
    private var _generation: UInt64 = 0
    private var _pendingEvents = 0

    // Main-thread-only AppKit / CoreGraphics handles.
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var workspaceObserver: NSObjectProtocol?

    private func currentActiveGeneration() -> UInt64? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _active ? _generation : nil
    }

    private func isCurrentGeneration(_ gen: UInt64) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _active && _generation == gen
    }

    private func beginSession() -> UInt64 {
        stateLock.lock()
        defer { stateLock.unlock() }
        _generation &+= 1
        if _generation == 0 { _generation = 1 }
        _active = true
        return _generation
    }

    private func endSession() {
        stateLock.lock()
        _active = false
        _generation &+= 1
        stateLock.unlock()
    }

    private func tryAcquireQueueSlot() -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard _pendingEvents < InputRecorder.maxPendingEvents else { return false }
        _pendingEvents += 1
        return true
    }

    private func releaseQueueSlot() {
        stateLock.lock()
        _pendingEvents = max(0, _pendingEvents - 1)
        stateLock.unlock()
    }

    func start(expectedKillEpoch: UInt64) throws -> [String: Any] {
        try requireAccessibility()
        try requireUsableSession()
        guard expectedKillEpoch == currentKillEpoch() else {
            throw HelperError(code: "CANCELLED", message: "stopped by local kill switch")
        }
        let generation: UInt64 = try onMain {
            guard expectedKillEpoch == currentKillEpoch() else {
                throw HelperError(code: "CANCELLED", message: "stopped by local kill switch")
            }
            if let existing = self.currentActiveGeneration() {
                return existing
            }
            let mask: CGEventMask =
                (CGEventMask(1) << CGEventMask(CGEventType.leftMouseDown.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.rightMouseDown.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.otherMouseDown.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.keyDown.rawValue))
            // Use `.defaultTap` returning events unmodified: under macOS TCC,
            // `.defaultTap` delivers both mouse and keyboard events under
            // Accessibility without requiring a separate Input Monitoring grant (M4).
            guard let createdTap = CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .defaultTap,
                eventsOfInterest: mask,
                callback: recordEventTapCallback,
                userInfo: Unmanaged.passUnretained(self).toOpaque()
            ) else {
                throw HelperError(
                    code: "PERMISSION_DENIED",
                    message: "could not create CGEventTap for recording; check Accessibility access",
                    permission: "accessibility"
                )
            }
            guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, createdTap, 0) else {
                CFMachPortInvalidate(createdTap)
                throw HelperError(code: "HELPER_FAILED", message: "could not create run loop source for recording tap")
            }
            let gen = self.beginSession()
            self.tap = createdTap
            self.runLoopSource = source
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            CGEvent.tapEnable(tap: createdTap, enable: true)
            // Guarantee an on-screen recording notice + Stop button while tap is active (H5).
            indicator.setNativeCaptureActive(true)

            self.workspaceObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didActivateApplicationNotification,
                object: nil,
                queue: .main
            ) { [weak self] notification in
                guard let self, let activeGen = self.currentActiveGeneration() else { return }
                guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
                let pid = app.processIdentifier
                if pid == helperPid || helperActivations.wasRecentlyActivated(pid: pid) { return }
                let snapshot = RecordedWindowSnapshot(
                    generation: activeGen,
                    pid: pid,
                    rawAppId: appKey(app),
                    rawProc: app.executableURL?.lastPathComponent ?? app.localizedName,
                    capturedAt: Date()
                )
                self.enqueueWindow(snapshot)
            }
            return gen
        }
        return ["generation": Int(truncatingIfNeeded: generation)]
    }

    func stop() {
        // Advance generation immediately so any in-flight recordQueue work becomes inert (H6).
        endSession()
        _ = try? onMain {
            if let tap = self.tap {
                CGEvent.tapEnable(tap: tap, enable: false)
            }
            if let source = self.runLoopSource {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
            }
            if let tap = self.tap {
                CFMachPortInvalidate(tap)
            }
            self.tap = nil
            self.runLoopSource = nil
            if let obs = self.workspaceObserver {
                NSWorkspace.shared.notificationCenter.removeObserver(obs)
                self.workspaceObserver = nil
            }
            indicator.setNativeCaptureActive(false)
        }
    }

    private func enqueuePointer(_ snap: RecordedPointerSnapshot) {
        guard tryAcquireQueueSlot() else { return }
        recordQueue.async { [weak self] in
            guard let self else { return }
            defer { self.releaseQueueSlot() }
            guard self.isCurrentGeneration(snap.generation) else { return }
            emit([
                "event": "record_input",
                "generation": Int(truncatingIfNeeded: snap.generation),
                "input": [
                    "kind": "pointer",
                    "x": snap.x,
                    "y": snap.y,
                    "button": snap.button,
                    "count": snap.count,
                    "at": formatIsoTimestamp(snap.capturedAt),
                ],
            ])
        }
    }

    private func enqueueKey(_ snap: RecordedKeySnapshot) {
        guard tryAcquireQueueSlot() else { return }
        recordQueue.async { [weak self] in
            guard let self else { return }
            defer { self.releaseQueueSlot() }
            guard self.isCurrentGeneration(snap.generation) else { return }
            switch snap.payload {
            case .key(let keys):
                emit([
                    "event": "record_input",
                    "generation": Int(truncatingIfNeeded: snap.generation),
                    "input": [
                        "kind": "key",
                        "keys": keys,
                        "at": formatIsoTimestamp(snap.capturedAt),
                    ],
                ])

            case .text(let redactedText, let fieldSecret):
                emit([
                    "event": "record_input",
                    "generation": Int(truncatingIfNeeded: snap.generation),
                    "input": [
                        "kind": "text",
                        "text": redactedText,
                        "fieldSecret": fieldSecret,
                        "at": formatIsoTimestamp(snap.capturedAt),
                    ],
                ])
            }
        }
    }

    private func enqueueWindow(_ snap: RecordedWindowSnapshot) {
        guard tryAcquireQueueSlot() else { return }
        recordQueue.async { [weak self] in
            guard let self else { return }
            defer { self.releaseQueueSlot() }
            guard self.isCurrentGeneration(snap.generation) else { return }
            let appId = sanitizeDisplayString(snap.rawAppId, maxLen: 1_024)
            guard !appId.isEmpty else { return }
            var input: [String: Any] = [
                "kind": "window",
                "app": appId,
                "at": formatIsoTimestamp(snap.capturedAt),
            ]
            if let rawProc = snap.rawProc {
                let proc = sanitizeDisplayString(rawProc, maxLen: 1_024)
                if !proc.isEmpty { input["processName"] = proc }
            }
            if let app = NSRunningApplication(processIdentifier: snap.pid) {
                let rawTitle = focusedWindowTitle(of: app)
                    ?? windowsOf(app).first.flatMap { stringAttribute($0, kAXTitleAttribute) }
                if let rawTitle {
                    let title = sanitizeDisplayString(rawTitle, maxLen: 1_024)
                    if !title.isEmpty { input["title"] = title }
                }
            }
            guard self.isCurrentGeneration(snap.generation) else { return }
            emit([
                "event": "record_input",
                "generation": Int(truncatingIfNeeded: snap.generation),
                "input": input,
            ])
        }
    }

    fileprivate func handleTapEvent(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if currentActiveGeneration() != nil, let tap {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
            return
        }
        guard let activeGen = currentActiveGeneration() else { return }
        if isSyntheticInputEvent(
            userData: event.getIntegerValueField(.eventSourceUserData),
            sourcePid: event.getIntegerValueField(.eventSourceUnixProcessID),
            helperPid: Int64(helperPid),
            sourceStateId: event.getIntegerValueField(.eventSourceStateID)
        ) {
            return
        }

        let capturedAt = Date()
        switch type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            let button: String
            switch type {
            case .leftMouseDown: button = "left"
            case .rightMouseDown: button = "right"
            case .otherMouseDown:
                guard event.getIntegerValueField(.mouseEventButtonNumber) == 2 else { return }
                button = "middle"
            default:
                return
            }
            guard let pt = checkedScreenPoint(x: Double(event.location.x), y: Double(event.location.y)) else { return }
            let count = event.getIntegerValueField(.mouseEventClickState) >= 2 ? 2 : 1
            enqueuePointer(
                RecordedPointerSnapshot(
                    generation: activeGen,
                    x: pt.x,
                    y: pt.y,
                    button: button,
                    count: count,
                    capturedAt: capturedAt
                )
            )

        case .keyDown:
            let keyCode = UInt16(clamping: event.getIntegerValueField(.keyboardEventKeycode))
            let flags = event.flags
            var chars = [UniChar](repeating: 0, count: 16)
            var actualLength = 0
            event.keyboardGetUnicodeString(
                maxStringLength: chars.count,
                actualStringLength: &actualLength,
                unicodeString: &chars
            )
            let unicodeStr = actualLength > 0
                ? String(utf16CodeUnits: chars, count: min(actualLength, chars.count))
                : ""
            guard let classified = classifyRecordedKeyEvent(
                keyCode: keyCode,
                unicodeString: unicodeStr,
                hasCommand: flags.contains(.maskCommand),
                hasControl: flags.contains(.maskControl),
                hasOption: flags.contains(.maskAlternate),
                hasShift: flags.contains(.maskShift)
            ) else {
                return
            }
            let frontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
            // Classify and redact synchronously at capture time before queuing so
            // a same-process focus change can never reclassify an earlier secret
            // keystroke as plain text (DR10 / H1).
            let payload: RecordedKeyPayload
            switch classified {
            case .key(let keys):
                if !isNonCharacterKeyChord(keys) {
                    let fieldSecret = classifyFocusedFieldSecretAtCapture(frontPid: frontPid)
                    if fieldSecret != "plain" { return }
                }
                payload = .key(keys)
            case .text(let rawText):
                let fieldSecret = classifyFocusedFieldSecretAtCapture(frontPid: frontPid)
                let safeText = redactRecordedTextIfNeeded(rawText, fieldSecret: fieldSecret)
                payload = .text(redactedText: safeText, fieldSecret: fieldSecret)
            }
            enqueueKey(
                RecordedKeySnapshot(
                    generation: activeGen,
                    payload: payload,
                    capturedAt: capturedAt
                )
            )

        default:
            break
        }
    }
}

private func recordEventTapCallback(
    _ proxy: CGEventTapProxy,
    _ type: CGEventType,
    _ event: CGEvent,
    _ userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    if let userInfo {
        let recorder = Unmanaged<InputRecorder>.fromOpaque(userInfo).takeUnretainedValue()
        recorder.handleTapEvent(type: type, event: event)
    }
    return Unmanaged.passUnretained(event)
}

let inputRecorder = InputRecorder()

// MARK: - Click-swallowing Point Picker (`pick_point`)

final class PointPicker: @unchecked Sendable {
    // All mutable state is accessed strictly on the main thread.
    private var activeRequestId: Int?
    private var tap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var timeoutWork: DispatchWorkItem?
    private var mouseUpDrainWork: DispatchWorkItem?
    private var pendingResult: [String: Any]?
    private var pendingButton: String?
    private var pendingEventNumber: Int64?
    /// True once request already replied/cancelled, while still draining a
    /// swallowed mouseDown's matching mouseUp for up to 500 ms (M1).
    private var drainingOnly = false
    /// Optional app scope active for this pick request (H5).
    private var pickScope: Set<String>?

    func start(requestId: Int, timeoutMs: Int, scope: Set<String>?, expectedKillEpoch: UInt64) {
        DispatchQueue.main.async {
            if clearCancelled(requestId) { return }
            guard expectedKillEpoch == currentKillEpoch() else {
                replyAsync(requestId, .failure(HelperError(code: "CANCELLED", message: "stopped by local kill switch")))
                return
            }
            guard AXIsProcessTrusted() else {
                replyAsync(
                    requestId,
                    .failure(HelperError(code: "PERMISSION_DENIED", message: "Accessibility access is off", permission: "accessibility"))
                )
                return
            }
            do {
                try requireUsableSession()
            } catch let error as HelperError {
                replyAsync(requestId, .failure(error))
                return
            } catch {
                replyAsync(requestId, .failure(HelperError(code: "HELPER_FAILED", message: error.localizedDescription)))
                return
            }
            // Cancel any previous in-flight pick cleanly before arming a new tap.
            if self.activeRequestId != nil || self.tap != nil {
                self.completeAndTeardown(result: nil, suppressReply: false, fromCallback: false, allowDrain: false)
            }
            // Re-check cancellation immediately before arming the tap (M6).
            if clearCancelled(requestId) { return }

            let mask: CGEventMask =
                (CGEventMask(1) << CGEventMask(CGEventType.leftMouseDown.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.leftMouseUp.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.rightMouseDown.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.rightMouseUp.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.otherMouseDown.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.otherMouseUp.rawValue))
                | (CGEventMask(1) << CGEventMask(CGEventType.keyDown.rawValue))

            guard let createdTap = CGEvent.tapCreate(
                tap: .cgSessionEventTap,
                place: .headInsertEventTap,
                options: .defaultTap,
                eventsOfInterest: mask,
                callback: pickPointTapCallback,
                userInfo: Unmanaged.passUnretained(self).toOpaque()
            ) else {
                replyAsync(
                    requestId,
                    .failure(HelperError(
                        code: "PERMISSION_DENIED",
                        message: "could not create active CGEventTap for pick_point; check Accessibility access",
                        permission: "accessibility"
                    ))
                )
                return
            }
            guard let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, createdTap, 0) else {
                CFMachPortInvalidate(createdTap)
                replyAsync(
                    requestId,
                    .failure(HelperError(code: "HELPER_FAILED", message: "could not create run loop source for pick_point tap"))
                )
                return
            }
            self.activeRequestId = requestId
            self.tap = createdTap
            self.runLoopSource = source
            self.pendingResult = nil
            self.pendingButton = nil
            self.pendingEventNumber = nil
            self.drainingOnly = false
            self.pickScope = scope
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            CGEvent.tapEnable(tap: createdTap, enable: true)

            let work = DispatchWorkItem { [weak self] in
                guard let self, self.activeRequestId == requestId else { return }
                self.completeAndTeardown(result: nil, suppressReply: false, fromCallback: false, allowDrain: true)
            }
            self.timeoutWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(timeoutMs), execute: work)
        }
    }

    func cancel(requestId: Int) {
        DispatchQueue.main.async {
            guard self.activeRequestId == requestId else { return }
            self.completeAndTeardown(result: nil, suppressReply: true, fromCallback: false, allowDrain: true)
        }
    }

    func stopAll(allowDrain: Bool = true) {
        _ = try? onMain {
            self.completeAndTeardown(result: nil, suppressReply: true, fromCallback: false, allowDrain: allowDrain)
        }
    }

    private func teardownTapNow(fromCallback: Bool) {
        timeoutWork?.cancel()
        timeoutWork = nil
        mouseUpDrainWork?.cancel()
        mouseUpDrainWork = nil
        pendingResult = nil
        pendingButton = nil
        pendingEventNumber = nil
        drainingOnly = false
        pickScope = nil

        let oldTap = tap
        let oldSource = runLoopSource
        tap = nil
        runLoopSource = nil

        if let oldTap {
            CGEvent.tapEnable(tap: oldTap, enable: false)
        }
        let invalidate = {
            if let oldSource {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), oldSource, .commonModes)
            }
            if let oldTap {
                CFMachPortInvalidate(oldTap)
            }
        }
        if fromCallback {
            DispatchQueue.main.async(execute: invalidate)
        } else {
            invalidate()
        }
    }

    private func completeAndTeardown(
        result: [String: Any]?,
        suppressReply: Bool,
        fromCallback: Bool,
        allowDrain: Bool
    ) {
        timeoutWork?.cancel()
        timeoutWork = nil

        let reqId = activeRequestId
        activeRequestId = nil
        if let reqId {
            // Always consume cancellation state on every terminal path (M6).
            let wasCancelled = clearCancelled(reqId)
            if !suppressReply && !wasCancelled {
                replyAsync(reqId, .success(result))
            }
        }

        // If a mouseDown was already swallowed, drain ONLY its matching mouseUp
        // for up to 500 ms so the orphaned release does not leak to the app (M1 / M5).
        if allowDrain && pendingButton != nil && pendingEventNumber != nil {
            pendingResult = nil
            drainingOnly = true
            // Always replace any earlier grace timer (whose activeRequestId guard
            // is now nil) with an unconditional teardown timer (M5).
            mouseUpDrainWork?.cancel()
            mouseUpDrainWork = nil
            let drain = DispatchWorkItem { [weak self] in
                self?.teardownTapNow(fromCallback: false)
            }
            mouseUpDrainWork = drain
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(500), execute: drain)
            return
        }

        teardownTapNow(fromCallback: fromCallback)
    }

    private func matchesPendingRelease(type: CGEventType, event: CGEvent) -> Bool {
        guard let button = pendingButton, let expectedNum = pendingEventNumber else { return false }
        let eventNum = event.getIntegerValueField(.mouseEventNumber)
        guard eventNum == expectedNum else { return false }
        switch type {
        case .leftMouseUp: return button == "left"
        case .rightMouseUp: return button == "right"
        case .otherMouseUp:
            return button == "middle" && event.getIntegerValueField(.mouseEventButtonNumber) == 2
        default:
            return false
        }
    }

    fileprivate func handleTapEvent(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return Unmanaged.passUnretained(event)
        }
        if isSyntheticInputEvent(
            userData: event.getIntegerValueField(.eventSourceUserData),
            sourcePid: event.getIntegerValueField(.eventSourceUnixProcessID),
            helperPid: Int64(helperPid),
            sourceStateId: event.getIntegerValueField(.eventSourceStateID)
        ) {
            return Unmanaged.passUnretained(event)
        }

        // Draining only the matching mouseUp of an already-swallowed mouseDown (M1).
        if drainingOnly {
            if matchesPendingRelease(type: type, event: event) {
                teardownTapNow(fromCallback: true)
                return nil
            }
            return Unmanaged.passUnretained(event)
        }

        guard let reqId = activeRequestId else {
            return Unmanaged.passUnretained(event)
        }

        // Already swallowed mouseDown: ALWAYS swallow its matching mouseUp even
        // if cancellation arrived simultaneously, and let Escape cancel while
        // preserving the bounded release drain (M1 / M5 / Low #2).
        if let captured = pendingResult {
            if matchesPendingRelease(type: type, event: event) {
                let cancelled = isCancelled(reqId)
                completeAndTeardown(result: cancelled ? nil : captured, suppressReply: cancelled, fromCallback: true, allowDrain: false)
                return nil
            }
            if type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == Int64(kVK_Escape) {
                completeAndTeardown(result: nil, suppressReply: false, fromCallback: true, allowDrain: true)
                return nil
            }
            if isCancelled(reqId) {
                completeAndTeardown(result: nil, suppressReply: true, fromCallback: true, allowDrain: true)
            }
            return Unmanaged.passUnretained(event)
        }

        if isCancelled(reqId) {
            completeAndTeardown(result: nil, suppressReply: true, fromCallback: true, allowDrain: false)
            return Unmanaged.passUnretained(event)
        }

        if type == .keyDown {
            if event.getIntegerValueField(.keyboardEventKeycode) == Int64(kVK_Escape) {
                completeAndTeardown(result: nil, suppressReply: false, fromCallback: true, allowDrain: false)
                return nil
            }
            return Unmanaged.passUnretained(event)
        }

        switch type {
        case .leftMouseDown, .rightMouseDown, .otherMouseDown:
            // Keep the local recording Stop button always reachable (M1 / H5).
            if indicator.isPointInRecordingPill(screenPoint: event.location) {
                return Unmanaged.passUnretained(event)
            }
            let button: String
            switch type {
            case .leftMouseDown: button = "left"
            case .rightMouseDown: button = "right"
            case .otherMouseDown:
                guard event.getIntegerValueField(.mouseEventButtonNumber) == 2 else {
                    return Unmanaged.passUnretained(event)
                }
                button = "middle"
            default:
                return Unmanaged.passUnretained(event)
            }
            let eventNum = event.getIntegerValueField(.mouseEventNumber)
            guard let pt = checkedScreenPoint(x: Double(event.location.x), y: Double(event.location.y)) else {
                // Arrange to drain the matching release since mouseDown is swallowed (M5).
                pendingButton = button
                pendingEventNumber = eventNum
                completeAndTeardown(result: nil, suppressReply: false, fromCallback: true, allowDrain: true)
                return nil
            }
            // Enforce optional request appScope on picked points without touching
            // the work queue's global `appScope` (H5).
            if let scope = pickScope {
                let isPidAllowed: (pid_t) -> Bool = { pid in
                    guard pid > 0, pid != helperPid,
                          let app = NSRunningApplication(processIdentifier: pid) else { return false }
                    let names = [app.localizedName, app.bundleIdentifier]
                        .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
                    return names.contains { !$0.isEmpty && scope.contains($0) }
                }
                let point = CGPoint(x: pt.x, y: pt.y)
                let allowed = isPidAllowed(hitOwner(point)) && isPidAllowed(ownerAt(point, screenWindows()))
                if !allowed {
                    pendingButton = button
                    pendingEventNumber = eventNum
                    completeAndTeardown(result: nil, suppressReply: false, fromCallback: true, allowDrain: true)
                    return nil
                }
            }
            let result: [String: Any] = ["x": pt.x, "y": pt.y, "button": button]
            pendingResult = result
            pendingButton = button
            pendingEventNumber = eventNum
            let grace = DispatchWorkItem { [weak self] in
                guard let self, self.activeRequestId == reqId, let pending = self.pendingResult else { return }
                self.completeAndTeardown(result: pending, suppressReply: false, fromCallback: false, allowDrain: false)
            }
            mouseUpDrainWork = grace
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(500), execute: grace)
            // Swallow mouseDown so the target macOS application never receives the click.
            return nil

        default:
            return Unmanaged.passUnretained(event)
        }
    }
}

private func pickPointTapCallback(
    _ proxy: CGEventTapProxy,
    _ type: CGEventType,
    _ event: CGEvent,
    _ userInfo: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let userInfo else { return Unmanaged.passUnretained(event) }
    let picker = Unmanaged<PointPicker>.fromOpaque(userInfo).takeUnretainedValue()
    return picker.handleTapEvent(type: type, event: event)
}

let pointPicker = PointPicker()
