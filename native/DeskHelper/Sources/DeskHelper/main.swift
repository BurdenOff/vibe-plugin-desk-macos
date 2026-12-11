// vibe-desk-macos-helper: the macOS half of @vibecontrols/vibe-plugin-desk-macos
// (BOFF-16565, BOFF-17995).
//
// It ships as an app bundle, "VibeControls Desk Helper.app" (bundle id
// com.vibecontrols.desk-helper), and the plugin starts it through
// LaunchServices (`open -n -g`), so macOS treats it as its own responsible
// process: the Accessibility and Screen Recording entries in System Settings
// name "VibeControls Desk Helper", not the agent's `bun`.
//
// Transport. Started with `--socket <path> --token <token>`, the helper
// connects to the plugin's Unix socket at <path>, sends one hello line,
// `{"hello":{"token":"<token>","pid":<pid>,"protocol":2}}`, and then speaks
// the protocol over that socket. Without `--socket` it speaks it on
// stdin/stdout (development). Either way it reads one JSON request per line
// and answers one JSON line per request (protocol: src/native.ts). It also
// writes unsolicited event lines, `{"event":"kill","source":"menu"}`, when
// the person presses "Stop Steward" in the menu bar or the kill-switch hotkey
// (Control-Option-Command-K). When the connection closes it exits, so a
// launch without a plugin on the other end (a double-click, or the
// "Quit & Reopen" button macOS offers after a Screen Recording grant) ends at
// once.
//
//   Accessibility API  snapshots (AXUIElement tree), focus, AXPress
//   CGEvent            mouse, keyboard and scroll input
//   ScreenCaptureKit   screenshots (macOS 14+), with the indicator excluded
//   AppKit             the "Steward in control" menu bar item and border
//   Carbon             the kill-switch hotkey (RegisterEventHotKey), which
//                      needs no permission, so it works before and after the
//                      Accessibility grant without a restart
//
// Secure text fields are never read: their values are not put in snapshots.
// The helper keeps no state across runs and writes nothing to disk.

import AppKit
import ApplicationServices
import Carbon.HIToolbox
import DeskHelperCore
import Foundation
import ScreenCaptureKit

// MARK: - Transport

/// Where protocol lines go and come from: the plugin's socket, or stdin/stdout.
var inputFd: Int32 = STDIN_FILENO
var outputFd: Int32 = STDOUT_FILENO

let outputLock = NSLock()

/// Write all of `data` to the output, or exit: a plugin that stopped reading
/// is gone, and a helper nobody listens to must not keep control of the Mac.
func writeAll(_ data: Data) {
    data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
        guard var pointer = raw.baseAddress else { return }
        var left = raw.count
        while left > 0 {
            let written = Darwin.write(outputFd, pointer, left)
            if written < 0 {
                if errno == EINTR { continue }
                exit(0)
            }
            left -= written
            pointer = pointer.advanced(by: written)
        }
    }
}

func emit(_ object: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
    data.append(0x0A)
    outputLock.lock()
    writeAll(data)
    outputLock.unlock()
}

/// Reads newline-terminated lines from a file descriptor, bounded by `maxLineBytes`.
final class LineReader {
    private static let maxLineBytes = 16 * 1024 * 1024
    private let fd: Int32
    private var buffer = Data()
    private var chunk = [UInt8](repeating: 0, count: 64 * 1024)
    private var droppingOversized = false

    init(fd: Int32) { self.fd = fd }

    /// The next line without its newline, or nil at end of input.
    func next() -> String? {
        while true {
            if let newline = buffer.firstIndex(of: 0x0A) {
                let line = buffer[buffer.startIndex..<newline]
                buffer.removeSubrange(buffer.startIndex...newline)
                if droppingOversized || line.count > LineReader.maxLineBytes {
                    droppingOversized = false
                    continue
                }
                return String(decoding: line, as: UTF8.self)
            }
            if buffer.count > LineReader.maxLineBytes {
                buffer.removeAll(keepingCapacity: false)
                droppingOversized = true
            }
            let count = chunk.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress, $0.count) }
            if count < 0 && errno == EINTR { continue }
            if count <= 0 {
                if droppingOversized || buffer.isEmpty || buffer.count > LineReader.maxLineBytes { return nil }
                let rest = String(decoding: buffer, as: UTF8.self)
                buffer.removeAll()
                return rest
            }
            if !droppingOversized {
                buffer.append(contentsOf: chunk[0..<count])
            } else if let newline = chunk[0..<count].firstIndex(of: 0x0A) {
                droppingOversized = false
                if newline + 1 < count {
                    buffer.append(contentsOf: chunk[(newline + 1)..<count])
                }
            }
        }
    }
}

/// Connect to the plugin's Unix socket. Nil when it cannot be reached.
func connectSocket(_ path: String) -> Int32? {
    var address = sockaddr_un()
    let bytes = Array(path.utf8)
    guard bytes.count < MemoryLayout.size(ofValue: address.sun_path) else { return nil }
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return nil }
    address.sun_family = sa_family_t(AF_UNIX)
    address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
    withUnsafeMutableBytes(of: &address.sun_path) { raw in
        raw.copyBytes(from: bytes)
    }
    let connected = withUnsafePointer(to: &address) { pointer in
        pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    guard connected == 0 else {
        close(fd)
        return nil
    }
    var on: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    return fd
}

/// The value after `name` in the command line, if any.
func argument(_ name: String) -> String? {
    let args = CommandLine.arguments
    guard let index = args.firstIndex(of: name), index + 1 < args.count else { return nil }
    return args[index + 1]
}

struct HelperError: Error {
    let code: String
    let message: String
    var permission: String? = nil
    /// Desk contract v3 `error.detail` (for example `matches`, `reason`).
    var detail: [String: Any]? = nil
}

func reply(_ id: Int, _ result: Result<Any?, HelperError>) {
    switch result {
    case .success(let value):
        emit(["id": id, "ok": true, "result": value ?? NSNull()])
    case .failure(let error):
        var body: [String: Any] = ["code": error.code, "message": error.message]
        if let permission = error.permission { body["permission"] = permission }
        if let detail = error.detail { body["detail"] = detail }
        emit(["id": id, "ok": false, "error": body])
    }
}

// MARK: - Permissions

func permissionState() -> [String: Any] {
    [
        "accessibility": AXIsProcessTrusted(),
        "screenRecording": CGPreflightScreenCaptureAccess(),
        "killEpoch": Int(truncatingIfNeeded: currentKillEpoch()),
    ]
}

/// Ask macOS for the missing permissions. macOS shows its own alert only the
/// first time an app asks, so the plugin sets `openSettings` on a repeat
/// request and the helper then opens System Settings at the pane of the first
/// permission still missing. The first request never opens the pane: the
/// alert would open behind System Settings.
func requestPermissions(_ names: [String], openSettings: Bool) -> [String: Any] {
    // The prompts are UI: ask for them on the main thread.
    DispatchQueue.main.sync {
        if names.contains("accessibility") && !AXIsProcessTrusted() {
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            _ = AXIsProcessTrustedWithOptions(options)
        }
        if names.contains("screenRecording") && !CGPreflightScreenCaptureAccess() {
            _ = CGRequestScreenCaptureAccess()
        }
    }
    if openSettings {
        if names.contains("accessibility") && !AXIsProcessTrusted() {
            openSettingsPane("Privacy_Accessibility")
        } else if names.contains("screenRecording") && !CGPreflightScreenCaptureAccess() {
            openSettingsPane("Privacy_ScreenCapture")
        }
    }
    return permissionState()
}

func openSettingsPane(_ anchor: String) {
    if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)") {
        DispatchQueue.main.async { NSWorkspace.shared.open(url) }
    }
}

func requireAccessibility() throws {
    if !AXIsProcessTrusted() {
        throw HelperError(code: "PERMISSION_DENIED", message: "Accessibility access is off", permission: "accessibility")
    }
}

// MARK: - Apps

func appInfo(_ app: NSRunningApplication) -> [String: Any] {
    var info: [String: Any] = ["name": app.localizedName ?? app.bundleIdentifier ?? "unknown", "pid": Int(app.processIdentifier)]
    if let bundle = app.bundleIdentifier { info["bundleId"] = bundle }
    return info
}

func findApp(_ name: String) -> NSRunningApplication? {
    let wanted = name.lowercased()
    return NSWorkspace.shared.runningApplications.first { app in
        app.activationPolicy == .regular &&
            ((app.localizedName?.lowercased() == wanted) || (app.bundleIdentifier?.lowercased() == wanted)) &&
            appInScope(app)
    }
}

// MARK: - Accessibility tree

/// Refs from the last snapshot (or v3 find or tree snapshot). Valid until
/// the next one. v3 refs are named "a<n>" and never reused (`addRef` in
/// V3.swift); the version 2 snapshot's are "e<n>".
var refs: [String: AXUIElement] = [:]
let maxNodes = 2_000
let maxDepth = 12

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func snapshot() throws -> [String: Any] {
    try requireAccessibility()
    resetRefs()
    guard let front = NSWorkspace.shared.frontmostApplication else {
        return ["app": NSNull(), "nodes": []]
    }
    // With an app scope (BOFF-18648) the app in front must be approved, and
    // its elements that another app's window covers are left out: their
    // children move up to the nearest element that is kept.
    if appScope != nil { try requirePidInScope(front.processIdentifier) }
    let layers = appScope != nil ? screenWindows() : nil
    let root = AXUIElementCreateApplication(front.processIdentifier)
    var count = 0
    var visited = 0
    /// The node for `element`, or under a scope, when another app's window
    /// covers it, its children's nodes in its place.
    func walk(_ element: AXUIElement, _ depth: Int) -> [[String: Any]] {
        if count >= maxNodes || depth > maxDepth || visited >= maxNodes * 4 { return [] }
        visited += 1
        if let layers, depth > 0, !shownInScope(frame(of: element), pidOf(element), layers) {
            let children = (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
            return scopedChildren(element, children).flatMap { walk($0, depth + 1) }
        }
        count += 1
        let ref = "e\(count)"
        refs[ref] = element
        let role = (attribute(element, kAXRoleAttribute) as? String) ?? "AXUnknown"
        let subrole = attribute(element, kAXSubroleAttribute) as? String
        var node: [String: Any] = ["ref": ref, "role": role]
        if let title = (attribute(element, kAXTitleAttribute) as? String) ?? (attribute(element, kAXDescriptionAttribute) as? String), !title.isEmpty {
            node["name"] = title
        }
        if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
            node["secure"] = true
        } else if let value = attribute(element, kAXValueAttribute) as? String, !value.isEmpty {
            node["value"] = String(value.prefix(2_000))
        }
        if let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
            let mapped = scopedChildren(element, children).flatMap { walk($0, depth + 1) }
            if !mapped.isEmpty { node["children"] = mapped }
        }
        return [node]
    }
    let nodes = walk(root, 0)
    return ["app": appInfo(front), "nodes": nodes]
}

func frame(of element: AXUIElement) -> CGRect? {
    guard let posValue = attribute(element, kAXPositionAttribute), let sizeValue = attribute(element, kAXSizeAttribute) else { return nil }
    var position = CGPoint.zero
    var size = CGSize.zero
    // AXValue is a CFTypeRef; these attributes always hold CGPoint/CGSize values.
    AXValueGetValue(posValue as! AXValue, .cgPoint, &position)
    AXValueGetValue(sizeValue as! AXValue, .cgSize, &size)
    return CGRect(origin: position, size: size)
}

/// The process a resolved target belongs to: its element's, else the owner
/// of the window on top at its point (0 without a scope, where it is unused).
func targetPid(_ point: CGPoint, _ element: AXUIElement?) -> pid_t {
    guard appScope != nil else { return 0 }
    if let element { return pidOf(element) }
    return ownerAt(point, screenWindows())
}

/// The screen point a target resolves to, and the element when it is a ref.
func resolve(_ target: [String: Any]) throws -> (CGPoint, AXUIElement?) {
    switch target["by"] as? String {
    case "point":
        guard let x = target["x"] as? Double, let y = target["y"] as? Double else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "point target without x and y", detail: ["matches": 0])
        }
        // With an app scope, refused before the pointer moves (BOFF-18648).
        try requireScopeAt(CGPoint(x: x, y: y))
        return (CGPoint(x: x, y: y), nil)
    case "ref":
        guard let ref = target["ref"] as? String, let element = refs[ref], let rect = frame(of: element) else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "ref is not in the last snapshot; take a new snapshot", detail: ["matches": 0])
        }
        try requireElementInScope(element)
        try requireNotAppleMenu(element)
        return (CGPoint(x: rect.midX, y: rect.midY), element)
    case "window":
        guard let app = target["app"] as? String else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "window target without app", detail: ["matches": 0])
        }
        try requireAppNameInScope(app)
        let window = try focusWindow(app, target["title"] as? String)
        guard let rect = frame(of: window) else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "the window of \(app) has no frame", detail: ["matches": 0])
        }
        return (CGPoint(x: rect.midX, y: rect.midY), nil)
    case "selector":
        // Desk contract v3 (V3.swift): one element or TARGET_NOT_FOUND, and
        // like every v3 lookup, never on a locked screen.
        try requireUsableSession()
        let element = try oneElement(target)
        guard let rect = frame(of: element) else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "the element has no position on the screen", detail: ["matches": 0])
        }
        return (CGPoint(x: rect.midX, y: rect.midY), element)
    default:
        throw HelperError(code: "TARGET_NOT_FOUND", message: "unknown target", detail: ["matches": 0])
    }
}

@discardableResult
func focusWindow(_ name: String, _ title: String?) throws -> AXUIElement {
    try requireAccessibility()
    try requireAppNameInScope(name)
    guard let app = findApp(name) else {
        throw HelperError(code: "TARGET_NOT_FOUND", message: "\(name) is not running", detail: ["matches": 0])
    }
    markHelperActivation(pid: app.processIdentifier)
    app.activate()
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    let windows = (attribute(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    let match = windows.first { window in
        guard let title else { return true }
        return ((attribute(window, kAXTitleAttribute) as? String) ?? "").localizedCaseInsensitiveContains(title)
    }
    guard let window = match else {
        throw HelperError(code: "TARGET_NOT_FOUND", message: "no window of \(name)\(title.map { " titled \($0)" } ?? "")", detail: ["matches": 0])
    }
    AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    return window
}

// MARK: - Input

let source = CGEventSource(stateID: .hidSystemState)

/// Post an event with exactly the modifier flags given. An event made from
/// `source` otherwise inherits the modifiers of the last event this helper
/// posted: after Command-A, typed text arrived as Command-shortcuts and no
/// text appeared (seen on a real Mac, BOFF-17995).
func post(_ event: CGEvent?, flags: CGEventFlags = [], pid: pid_t? = nil) {
    guard let event else { return }
    // Stamp synthetic userData marker so the native recorder tap never records
    // events injected by this helper (BOFF-19528).
    event.setIntegerValueField(.eventSourceUserData, value: helperSyntheticEventMarker)
    event.flags = flags
    if let pid, pid > 0 {
        event.postToPid(pid)
    } else {
        event.post(tap: .cghidEventTap)
    }
}

/// Tell the system no modifier is held any more, after a key combination.
func releaseModifiers() {
    guard let event = CGEvent(source: source) else { return }
    event.type = .flagsChanged
    post(event)
}

func click(_ target: [String: Any], button: String, count: Int) throws {
    try requireAccessibility()
    let (point, element) = try resolve(target)
    if let element, button == "left", count == 1,
       AXUIElementPerformAction(element, kAXPressAction as CFString) == .success {
        return
    }
    let down: CGEventType = button == "right" ? .rightMouseDown : .leftMouseDown
    let up: CGEventType = button == "right" ? .rightMouseUp : .leftMouseUp
    let mouseButton: CGMouseButton = button == "right" ? .right : .left
    for clickState in 1...max(1, count) {
        // The window that receives each click, checked right before it: a
        // first click may close an approved window and uncover another app
        // (BOFF-18648).
        try requireScopeAt(point)
        for type in [down, up] {
            let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: mouseButton)
            event?.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
            post(event)
        }
    }
}

func typeText(_ text: String, target: [String: Any]?, expectedWindow: ExpectedWindowBinding? = nil) throws {
    try requireAccessibility()
    if expectedWindow != nil {
        // Fail closed before focusing or posting anything when screen is locked
        // or the Aqua session is inactive (P2-17c / BOFF-19528).
        let sess = sessionState()
        if !sess.present || !sess.onConsole || sess.locked {
            throw HelperError(
                code: "UNEXPECTED_WINDOW",
                message: "screen is locked or session is not active; refusing to type",
                detail: ["reason": sess.locked ? "locked" : (sess.present ? "not_on_console" : "no_session")]
            )
        }
    }
    var wanted: pid_t = 0
    if let target {
        let (point, element) = try resolve(target)
        wanted = targetPid(point, element)
        // A window target names its app: wait for that app, not whatever
        // covers the window's centre.
        if appScope != nil, (target["by"] as? String) == "window", let name = target["app"] as? String, let app = findApp(name) {
            wanted = app.processIdentifier
        }
        if let element {
            AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        }
    }
    // With an app scope the keystrokes go only to the approved app in front,
    // and stop when that app changes (BOFF-18648). After focusing a target
    // its own app may take a moment to come forward.
    let typingPid = try requireFrontInScope(wait: target != nil ? scopeFocusWait : 0, wanted: wanted)
    // Atomically verify and pin expectedWindow immediately before posting keystrokes (H2).
    let pinnedExpected: VerifiedExpectedWindow? = try expectedWindow.map {
        try requireExpectedWindow($0, wait: target != nil ? scopeFocusWait : 0)
    }
    // When both appScope and expectedWindow are active, require the pinned
    // delivery PID to match the allowlisted foreground PID (M2).
    if let pinnedExpected {
        try requirePidInScope(pinnedExpected.pid)
        if typingPid != 0 && pinnedExpected.pid != typingPid {
            throw HelperError(
                code: "UNEXPECTED_WINDOW",
                message: "pinned window process does not match scoped foreground process; refusing to type",
                detail: ["reason": "window_mismatch"]
            )
        }
    }
    let effectiveScopePid = pinnedExpected?.pid ?? typingPid
    // CGEvent carries at most 20 UTF-16 units per event; use smaller chunks under
    // expectedWindow or appScope so focus drift / cancellation is caught quickly.
    let step = expectedWindow != nil ? 8 : (appScope != nil ? scopedTypeChunk : 20)
    let units = Array(text.utf16)
    var index = 0
    while index < units.count {
        if isCancelled(currentRequest) { throw HelperError(code: "CANCELLED", message: "cancelled") }
        try requireSameFront(effectiveScopePid)
        let chunk = Array(units[index..<min(index + step, units.count)])
        // Prepare both CGEvent objects BEFORE the final verification gate so
        // zero allocations occur between the final check and delivery (M1).
        let keyDownEvent = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true)
        keyDownEvent?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        let keyUpEvent = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
        keyUpEvent?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)

        if let expectedWindow, let pinnedExpected {
            // Single consolidated verification: atomic AX title+main batch is the
            // final AX call, followed immediately by AX-free session, foreground
            // PID, WindowServer layer-0 topmost, and scope checks before post.
            try requireExpectedWindow(expectedWindow, wait: 0, pinned: pinnedExpected)
            try requirePidInScope(pinnedExpected.pid)
            try requireSameFront(pinnedExpected.pid)
        } else if isCancelled(currentRequest) {
            throw HelperError(code: "CANCELLED", message: "cancelled")
        }
        let targetDeliveryPid = pinnedExpected?.pid
        post(keyDownEvent, pid: targetDeliveryPid)
        post(keyUpEvent, pid: targetDeliveryPid)
        index += step
    }
}

let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12,
    "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23,
    "9": 25, "7": 26, "8": 28, "0": 29, "o": 31, "u": 32, "i": 34, "p": 35, "l": 37, "j": 38, "k": 40,
    "n": 45, "m": 46, "enter": 36, "return": 36, "tab": 48, "space": 49, "backspace": 51, "delete": 51,
    "escape": 53, "esc": 53, "forwarddelete": 117, "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
    "left": 123, "right": 124, "down": 125, "up": 126, "arrowleft": 123, "arrowright": 124,
    "arrowdown": 125, "arrowup": 126, "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
    "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
]

let modifiers: [String: CGEventFlags] = [
    "cmd": .maskCommand, "command": .maskCommand, "meta": .maskCommand,
    "shift": .maskShift, "alt": .maskAlternate, "option": .maskAlternate,
    "ctrl": .maskControl, "control": .maskControl,
]

func pressKeys(_ keys: [String]) throws {
    try requireAccessibility()
    var flags: CGEventFlags = []
    var codes: [CGKeyCode] = []
    for key in keys.map({ $0.lowercased() }) {
        if let flag = modifiers[key] { flags.insert(flag) }
        else if let code = keyCodes[key] { codes.append(code) }
        else { throw HelperError(code: "UNSUPPORTED", message: "unknown key '\(key)'") }
    }
    // With an app scope the keys go only to the approved app in front
    // (BOFF-18648); the plugin refused system shortcuts before this. When
    // the app in front changes part way, the modifiers are still released.
    defer { if !flags.isEmpty { releaseModifiers() } }
    let frontApp = try requireFrontInScope(wait: 0)
    for code in codes {
        try requireSameFront(frontApp)
        for keyDown in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: keyDown)
            post(event, flags: flags)
        }
    }
}

func scroll(_ target: [String: Any]?, dx: Int32, dy: Int32) throws {
    try requireAccessibility()
    // The wheel event is bound to the point it was checked at (BOFF-18648).
    var at: CGPoint? = nil
    if let target {
        let (point, _) = try resolve(target)
        try requireScopeAt(point)
        post(CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left))
        at = point
    } else if appScope != nil {
        // The wheel goes to the window under the pointer.
        guard let pointer = CGEvent(source: nil)?.location else { throw notOnAllowList("none") }
        at = pointer
    }
    let wheel = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)
    if let at {
        wheel?.location = at
        try requireScopeAt(at)
    }
    post(wheel)
}

// MARK: - Screenshot

private struct AxRef: Hashable {
    let element: AXUIElement
    func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }
    static func == (lhs: AxRef, rhs: AxRef) -> Bool { CFEqual(lhs.element, rhs.element) }
}

/// HIServices function mapping an AXWindow element to its exact CGWindowID.
@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ outWindow: UnsafeMutablePointer<CGWindowID>) -> AXError

func axWindowID(_ element: AXUIElement) -> CGWindowID? {
    var winID: CGWindowID = 0
    return _AXUIElementGetWindow(element, &winID) == .success && winID != 0 ? winID : nil
}

/// On-screen windows belonging to `pids` that intersect `displayFrame`, sorted
/// deterministically by window id for before/after geometry checks (BOFF-18783).
/// Returns `nil` if window enumeration fails (never masquerading as empty).
func screenLayers(on displayFrame: CGRect) -> [ScreenLayer]? {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    var layers: [ScreenLayer] = []
    for info in list {
        guard let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              pid != helperPid,
              let winId = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { continue }
        if let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0 { continue }
        guard let raw = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: raw),
              bounds.width > 0, bounds.height > 0,
              bounds.intersects(displayFrame) else { continue }
        layers.append(ScreenLayer(windowID: winId, pid: pid, bounds: bounds))
    }
    return layers
}

func capturedWindowFrames(for pids: Set<pid_t>, on displayFrame: CGRect) -> [CapturedWindowFrame]? {
    if pids.isEmpty { return [] }
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    var frames: [CapturedWindowFrame] = []
    for info in list {
        guard let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              pid != helperPid, pids.contains(pid),
              let winId = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { continue }
        if let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0 { continue }
        guard let raw = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: raw),
              bounds.width > 0, bounds.height > 0,
              bounds.intersects(displayFrame) else { continue }
        frames.append(CapturedWindowFrame(windowID: winId, pid: pid, frame: bounds))
    }
    frames.sort { $0.windowID < $1.windowID }
    return frames
}

/// Walks the FULL Accessibility tree of every captured approved application
/// on `displayFrame` (never skipping elements covered by another app's window)
/// so sensitive fields across the entire captured window are masked (BOFF-18783).
/// Fails closed on AX errors (including `.notImplemented`), malformed
/// attributes, cancellation, or deadline expiry, and masks in full any captured
/// window that cannot be unambiguously matched to an inspected AX window root.
private struct LiveSensitiveFieldInspector: SensitiveFieldInspector {
    private static let maxNodesPerApp = 20_000
    private static let maxDepth = 48

    let requestId: Int
    let deadline: Date

    private func checkBudget() throws {
        if isCancelled(requestId) {
            throw MaskingError.cancelled
        }
        if Date() > deadline {
            throw MaskingError.incompleteInspection("Accessibility masking inspection timed out")
        }
    }

    private enum VisitState {
        case inProgress
        case complete
        case incomplete
    }

    /// Strict AX attribute reader: checks cancellation and deadline, applies
    /// the remaining messaging timeout to the queried element, returns nil only
    /// when the attribute is legitimately absent (`.attributeUnsupported` or
    /// `.noValue`), and throws `incompleteInspection` on any error including
    /// `.notImplemented`.
    private func strictAttribute(_ element: AXUIElement, _ name: String, pid: pid_t) throws -> AnyObject? {
        try checkBudget()
        let remaining = max(0.05, deadline.timeIntervalSinceNow)
        AXUIElementSetMessagingTimeout(element, Float(min(1.0, remaining)))
        var value: AnyObject?
        let err = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        switch err {
        case .success:
            return value
        case .attributeUnsupported, .noValue:
            return nil
        default:
            throw MaskingError.incompleteInspection(
                "Accessibility read of \(name) failed for pid \(pid) (AXError \(err.rawValue))"
            )
        }
    }

    private func strictString(_ element: AXUIElement, _ name: String, pid: pid_t) throws -> String? {
        guard let value = try strictAttribute(element, name, pid: pid) else { return nil }
        guard let str = value as? String else {
            throw MaskingError.incompleteInspection("malformed string for \(name) in pid \(pid)")
        }
        return str
    }

    private func advertisedAttributeNames(_ element: AXUIElement) throws -> Set<String>? {
        try checkBudget()
        let remaining = max(0.05, deadline.timeIntervalSinceNow)
        AXUIElementSetMessagingTimeout(element, Float(min(1.0, remaining)))
        var names: CFArray?
        let err = AXUIElementCopyAttributeNames(element, &names)
        guard err == .success, let list = names as? [String] else {
            return nil
        }
        return Set(list)
    }

    /// Strict reader for optional descriptive label attributes (`AXTitle`,
    /// `AXDescription`, `AXPlaceholderValue`, `AXIdentifier`, `AXHelp`).
    /// On `kAXErrorFailure` (`-25200`), checks `AXUIElementCopyAttributeNames`
    /// to verify whether the attribute is even advertised; if advertised (or
    /// inconclusive), returns `.unreadableMaskElement` so the caller fails
    /// closed by masking the element's frame instead of exposing a potentially
    /// sensitive control unmasked or discarding the entire screenshot.
    private func strictOptionalLabelString(
        _ element: AXUIElement,
        _ name: String,
        pid: pid_t,
        advertisedCache: inout Set<String>??
    ) throws -> OptionalLabelReadResult {
        try checkBudget()
        let remaining = max(0.05, deadline.timeIntervalSinceNow)
        AXUIElementSetMessagingTimeout(element, Float(min(1.0, remaining)))
        var value: AnyObject?
        let err = AXUIElementCopyAttributeValue(element, name as CFString, &value)
        if err == .success {
            guard let value else { return .absent }
            guard let str = value as? String else {
                throw MaskingError.incompleteInspection("malformed string for \(name) in pid \(pid)")
            }
            return .value(str)
        }
        let advertised: Set<String>?
        if err == .failure && optionalLabelAxAttributes.contains(name) {
            if let cached = advertisedCache {
                advertised = cached
            } else {
                let fetched = try advertisedAttributeNames(element)
                advertisedCache = .some(fetched)
                advertised = fetched
            }
        } else {
            advertised = nil
        }
        if let classified = classifyOptionalLabelAxError(
            err.rawValue,
            attribute: name,
            advertisedAttributes: advertised
        ) {
            return classified
        }
        throw MaskingError.incompleteInspection(
            "Accessibility read of \(name) failed for pid \(pid) (AXError \(err.rawValue))"
        )
    }

    private func strictFrame(_ element: AXUIElement, pid: pid_t) throws -> CGRect? {
        guard let posVal = try strictAttribute(element, kAXPositionAttribute, pid: pid),
              let sizeVal = try strictAttribute(element, kAXSizeAttribute, pid: pid) else {
            return nil
        }
        guard CFGetTypeID(posVal) == AXValueGetTypeID(),
              CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
            throw MaskingError.incompleteInspection("malformed AX frame type in pid \(pid)")
        }
        var position = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(posVal as! AXValue, .cgPoint, &position),
              AXValueGetValue(sizeVal as! AXValue, .cgSize, &size),
              position.x.isFinite, position.y.isFinite,
              size.width.isFinite, size.height.isFinite else {
            throw MaskingError.incompleteInspection("malformed AX frame in pid \(pid)")
        }
        return CGRect(origin: position, size: size)
    }

    func sensitiveRects(
        for pids: Set<pid_t>,
        capturedWindows: [CapturedWindowFrame],
        displayFrame: CGRect
    ) throws -> [CGRect] {
        var rects: [CGRect] = []
        for pid in pids.sorted() {
            try checkBudget()
            let pidCaptured = capturedWindows.filter { $0.pid == pid }
            if pidCaptured.isEmpty {
                continue
            }
            let pidCapturedIDs = Set(pidCaptured.map { $0.windowID })
            let axApp = AXUIElementCreateApplication(pid)
            let remaining = max(0.05, deadline.timeIntervalSinceNow)
            AXUIElementSetMessagingTimeout(axApp, Float(min(1.0, remaining)))
            guard let rawWindows = try strictAttribute(axApp, kAXWindowsAttribute, pid: pid) else {
                // App exposes no AXWindows attribute: mask any captured windows of this pid in full.
                for cw in pidCaptured {
                    rects.append(cw.frame)
                }
                continue
            }
            guard let axWindows = rawWindows as? [AXUIElement] else {
                throw MaskingError.incompleteInspection("malformed AXWindows for pid \(pid)")
            }
            var inspectedWindows: [InspectedAxWindow] = []
            var count = 0
            for window in axWindows {
                try checkBudget()
                // Only inspect AX windows whose CGWindowID is actually in the
                // ScreenCaptureKit filter; excluded/minimized windows cannot
                // contribute pixels, and any captured window lacking a matching
                // AX root is masked in full by unmatchedCapturedFrames.
                guard let winID = axWindowID(window), pidCapturedIDs.contains(winID) else {
                    continue
                }
                let winFrame = try strictFrame(window, pid: pid)
                var visited: [AxRef: VisitState] = [:]
                let walkedSubtree = try walk(
                    window,
                    depth: 0,
                    pid: pid,
                    windowFrame: winFrame,
                    visited: &visited,
                    count: &count,
                    rects: &rects
                )
                // Only count the window root as inspected when its entire
                // subtree was inspected cleanly; otherwise unmatchedCapturedFrames
                // masks the entire window in full.
                if walkedSubtree, let winFrame, winFrame.width > 0, winFrame.height > 0 {
                    inspectedWindows.append(InspectedAxWindow(windowID: winID, frame: winFrame))
                }
            }
            // Any captured window of this pid that could not be matched by
            // exact CGWindowID and geometry to an inspected AX root is masked in full.
            rects.append(contentsOf: unmatchedCapturedFrames(captured: pidCaptured, inspected: inspectedWindows))
        }
        return rects
    }

    /// Atomic leaf Accessibility roles that do not enclose child input
    /// controls. Any other role (including window roots, `AXWebArea`,
    /// `AXGroup`, `AXScrollArea`, or unknown roles) whose `AXChildren`
    /// attribute cannot be read causes the enclosing window to fail closed and
    /// be masked in full.
    private static let atomicLeafRoles: Set<String> = [
        "AXStaticText",
        "AXTextField",
        "AXSecureTextField",
        "AXTextArea",
        "AXSearchField",
        "AXComboBox",
        "AXCheckBox",
        "AXRadioButton",
        "AXButton",
        "AXPopUpButton",
        "AXMenuButton",
        "AXImage",
        "AXSlider",
        "AXIncrementor",
        "AXProgressIndicator",
        "AXBusyIndicator",
        "AXRelevanceIndicator",
        "AXLevelIndicator",
        "AXValueIndicator",
        "AXSplitter",
        "AXColorWell",
        "AXMenuItem",
        "AXLink",
        "AXHeading",
        "AXRulerMarker",
        "AXGrowArea",
        "AXMatte",
        "AXSortButton",
        "AXDisclosureTriangle",
        "AXMenuBarItem",
    ]

    @discardableResult
    private func walk(
        _ element: AXUIElement,
        depth: Int,
        pid: pid_t,
        windowFrame: CGRect?,
        visited: inout [AxRef: VisitState],
        count: inout Int,
        rects: inout [CGRect]
    ) throws -> Bool {
        try checkBudget()
        let key = AxRef(element: element)
        if let state = visited[key] {
            switch state {
            case .complete:
                return true
            case .inProgress, .incomplete:
                return false
            }
        }
        visited[key] = .inProgress
        count += 1
        if count > LiveSensitiveFieldInspector.maxNodesPerApp {
            throw MaskingError.incompleteInspection(
                "Accessibility tree for pid \(pid) exceeded masking node limit"
            )
        }
        let role = try strictString(element, kAXRoleAttribute, pid: pid)
        let subrole = try strictString(element, kAXSubroleAttribute, pid: pid)
        // A node with neither role nor subrole cannot be safely classified as
        // non-sensitive; fail closed so the enclosing window is masked in full.
        if role == nil && subrole == nil {
            visited[key] = .incomplete
            return false
        }
        var labels: [String?] = []
        var forceMaskElement = false
        if let role, sensitiveTextInputRoles.contains(role) {
            var elementAttrs: Set<String>?? = nil
            for attr in [
                kAXTitleAttribute,
                kAXDescriptionAttribute,
                "AXPlaceholderValue",
                "AXIdentifier",
                kAXHelpAttribute,
            ] {
                switch try strictOptionalLabelString(element, attr, pid: pid, advertisedCache: &elementAttrs) {
                case .value(let s):
                    labels.append(s)
                case .absent:
                    break
                case .unreadableMaskElement:
                    forceMaskElement = true
                }
            }
            // Also inspect a linked label element exposed via AXTitleUIElement;
            // fail closed if the attribute is present with an unexpected type.
            if let titleElRaw = try strictAttribute(element, kAXTitleUIElementAttribute, pid: pid) {
                guard CFGetTypeID(titleElRaw) == AXUIElementGetTypeID() else {
                    throw MaskingError.incompleteInspection("malformed AXTitleUIElement for pid \(pid)")
                }
                let titleEl = titleElRaw as! AXUIElement
                if let rawVal = try strictAttribute(titleEl, kAXValueAttribute, pid: pid) {
                    if let s = rawVal as? String {
                        labels.append(s)
                    } else if let attr = rawVal as? NSAttributedString {
                        labels.append(attr.string)
                    } else {
                        throw MaskingError.incompleteInspection("unreadable AXTitleUIElement AXValue for pid \(pid)")
                    }
                }
                var titleElAttrs: Set<String>?? = nil
                for attr in [kAXTitleAttribute, kAXDescriptionAttribute] {
                    switch try strictOptionalLabelString(titleEl, attr, pid: pid, advertisedCache: &titleElAttrs) {
                    case .value(let s):
                        labels.append(s)
                    case .absent:
                        break
                    case .unreadableMaskElement:
                        forceMaskElement = true
                    }
                }
            }
        }
        if forceMaskElement || isSensitiveField(role: role, subrole: subrole, labels: labels) {
            if let rect = try strictFrame(element, pid: pid), rect.width > 0, rect.height > 0 {
                rects.append(rect)
            } else if let windowFrame, windowFrame.width > 0, windowFrame.height > 0 {
                rects.append(windowFrame)
            } else {
                throw MaskingError.incompleteInspection(
                    "sensitive field in pid \(pid) has no readable frame"
                )
            }
        }
        guard let rawKids = try strictAttribute(element, kAXChildrenAttribute, pid: pid) else {
            // Only known atomic leaf controls (at depth > 0) may omit
            // AXChildren. A window root or any container role whose children
            // are unavailable fails closed so the window is masked in full.
            let leafOk = depth > 0 && role != nil && LiveSensitiveFieldInspector.atomicLeafRoles.contains(role!)
            visited[key] = leafOk ? .complete : .incomplete
            return leafOk
        }
        guard let kids = rawKids as? [AXUIElement] else {
            throw MaskingError.incompleteInspection("malformed AXChildren for pid \(pid)")
        }
        var allComplete = true
        if !kids.isEmpty {
            if depth >= LiveSensitiveFieldInspector.maxDepth {
                throw MaskingError.incompleteInspection(
                    "Accessibility tree for pid \(pid) exceeded masking depth limit"
                )
            }
            for child in kids {
                let childComplete = try walk(
                    child,
                    depth: depth + 1,
                    pid: pid,
                    windowFrame: windowFrame,
                    visited: &visited,
                    count: &count,
                    rects: &rects
                )
                if !childComplete {
                    allComplete = false
                }
            }
        }
        visited[key] = allComplete ? .complete : .incomplete
        return allComplete
    }
}

/// Produce a solid black CGImage of the given pixel size for empty scoped
/// captures without asking ScreenCaptureKit to include any windows.
private func makeBlackCGImage(width: Int, height: Int) throws -> CGImage {
    let w = max(1, width)
    let h = max(1, height)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: w,
        height: h,
        bitsPerComponent: 8,
        bytesPerRow: w * 4,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        throw MaskingError.renderFailed("could not allocate black canvas")
    }
    ctx.setFillColor(CGColor.black)
    ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))
    guard let image = ctx.makeImage() else {
        throw MaskingError.renderFailed("could not create black canvas image")
    }
    return image
}

func screenshot() throws -> [String: Any] {
    if !CGPreflightScreenCaptureAccess() {
        throw HelperError(code: "PERMISSION_DENIED", message: "Screen Recording access is off", permission: "screenRecording")
    }
    let scope = appScope
    let requestId = currentRequest
    if scope != nil && !AXIsProcessTrusted() {
        throw HelperError(
            code: "PERMISSION_DENIED",
            message: "Accessibility access is off, so sensitive fields in scoped screenshots cannot be masked",
            permission: "accessibility"
        )
    }
    let semaphore = DispatchSemaphore(value: 0)
    var output: Result<[String: Any], HelperError> = .failure(HelperError(code: "HELPER_FAILED", message: "no screenshot"))
    Task {
        do {
            let ownPid = ProcessInfo.processInfo.processIdentifier
            if let scope {
                // With an app scope (BOFF-18648, BOFF-18783) ScreenCaptureKit
                // composes the approved apps' windows whole on black — even
                // where another app covers them. Inspect every captured
                // approved window's full Accessibility tree before and after
                // capture (ignoring occlusion) and discard the image if
                // masking cannot be verified.
                let deadline = Date().addingTimeInterval(10.0)
                let inspector = LiveSensitiveFieldInspector(requestId: requestId, deadline: deadline)
                var reply: [String: Any]?
                for attempt in 0..<3 {
                    if isCancelled(requestId) {
                        throw HelperError(code: "CANCELLED", message: "cancelled")
                    }
                    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                        throw HelperError(code: "HELPER_FAILED", message: "no display")
                    }
                    let approved = content.applications.filter { app in
                        app.processID != ownPid && (scope.contains(app.applicationName.lowercased()) || scope.contains(app.bundleIdentifier.lowercased()))
                    }
                    let approvedPids = Set(approved.map { $0.processID })
                    // Restrict ScreenCaptureKit strictly to the exact verified
                    // SCWindow list (`SCContentFilter(display:including:)`), so
                    // no transient or uninspected window of an approved app can
                    // ever enter either capture.
                    let allApprovedSCWindows = content.windows.filter { win in
                        guard let owner = win.owningApplication else { return false }
                        return approvedPids.contains(owner.processID)
                    }
                    let cgBefore = capturedWindowFrames(for: approvedPids, on: display.frame)
                    let verifiedBefore: [CapturedWindowFrame]?
                    var includedSCWindows: [SCWindow] = []
                    var inventoryDisagreed = false
                    if let cgBefore {
                        let cgById = Dictionary(uniqueKeysWithValues: cgBefore.map { ($0.windowID, $0) })
                        var included: [CapturedWindowFrame] = []
                        var matchedIDs = Set<CGWindowID>()
                        for scWin in allApprovedSCWindows {
                            let onDisplay = scWin.frame.intersects(display.frame)
                            if let cgWin = cgById[scWin.windowID] {
                                if windowFramesMatch(cgWin.frame, scWin.frame) {
                                    included.append(cgWin)
                                    includedSCWindows.append(scWin)
                                    matchedIDs.insert(scWin.windowID)
                                } else {
                                    inventoryDisagreed = true
                                }
                            } else if onDisplay && scWin.frame.width > 0 && scWin.frame.height > 0 {
                                inventoryDisagreed = true
                            }
                        }
                        if matchedIDs.count != cgBefore.count {
                            inventoryDisagreed = true
                        }
                        included.sort { $0.windowID < $1.windowID }
                        verifiedBefore = included
                    } else {
                        verifiedBefore = nil
                    }
                    if inventoryDisagreed {
                        if attempt >= 2 {
                            throw HelperError(
                                code: "HELPER_FAILED",
                                message: "approved windows kept changing between window inventories while masking; try again"
                            )
                        }
                        try await Task.sleep(nanoseconds: 100_000_000)
                        continue
                    }
                    guard let layersBefore = screenLayers(on: display.frame) else {
                        throw HelperError(
                            code: "HELPER_FAILED",
                            message: "screenshot discarded because on-screen window layers could not be enumerated"
                        )
                    }
                    let occBefore = occludedRectsForApprovedWindows(
                        captured: verifiedBefore ?? [],
                        layers: layersBefore,
                        approvedPids: approvedPids
                    )
                    let includedIDs = Set(includedSCWindows.map { $0.windowID })
                    let filter = includedSCWindows.isEmpty
                        ? nil
                        : SCContentFilter(display: display, including: includedSCWindows)
                    let config = SCStreamConfiguration()
                    config.backgroundColor = CGColor.black
                    config.width = display.width
                    config.height = display.height
                    // Keep cursor out of scoped confirming captures so pointer
                    // movement does not perturb pixel-stability verification.
                    config.showsCursor = false
                    do {
                        let (maskedImage, maskedCount) = try await captureAndMaskScreenshot(
                            displayFrame: display.frame,
                            capturedWindowsBefore: verifiedBefore,
                            capturedWindowsAfter: {
                                guard let cgAfter = capturedWindowFrames(for: approvedPids, on: display.frame) else {
                                    return nil
                                }
                                // Keep only windows that were in the verified
                                // window-inclusion filter; any removed or moved
                                // included window trips `after != before`.
                                return cgAfter.filter { includedIDs.contains($0.windowID) }
                            },
                            occludingRectsBefore: occBefore,
                            occludingRectsAfter: {
                                guard let layersAfter = screenLayers(on: display.frame) else {
                                    return nil
                                }
                                return occludedRectsForApprovedWindows(
                                    captured: verifiedBefore ?? [],
                                    layers: layersAfter,
                                    approvedPids: approvedPids
                                )
                            },
                            accessibilityTrusted: { AXIsProcessTrusted() },
                            inspector: inspector,
                            maskUnstableWindowsOnFinalAttempt: attempt >= 2,
                            confirmDelayNanoseconds: 35_000_000,
                            capture: {
                                if let filter {
                                    return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                                }
                                return try makeBlackCGImage(width: display.width, height: display.height)
                            }
                        )
                        let rep = NSBitmapImageRep(cgImage: maskedImage)
                        guard let png = rep.representation(using: .png, properties: [:]) else {
                            throw HelperError(code: "HELPER_FAILED", message: "could not encode the screenshot")
                        }
                        reply = [
                            "pngBase64": png.base64EncodedString(),
                            "masked": maskedCount,
                            "fullWindowMasking": true,
                        ]
                        break
                    } catch MaskingError.cancelled {
                        throw HelperError(code: "CANCELLED", message: "cancelled")
                    } catch MaskingError.windowsChanged {
                        if attempt >= 2 {
                            throw HelperError(
                                code: "HELPER_FAILED",
                                message: "approved windows or sensitive fields kept changing while masking; try again"
                            )
                        }
                        try await Task.sleep(nanoseconds: 100_000_000)
                        continue
                    } catch MaskingError.accessibilityUnavailable {
                        throw HelperError(
                            code: "PERMISSION_DENIED",
                            message: "Accessibility access is off, so sensitive fields in scoped screenshots cannot be masked",
                            permission: "accessibility"
                        )
                    } catch MaskingError.incompleteInspection(let why) {
                        throw HelperError(
                            code: "HELPER_FAILED",
                            message: "screenshot discarded because sensitive fields could not be masked: \(why)"
                        )
                    } catch MaskingError.renderFailed(let why) {
                        throw HelperError(
                            code: "HELPER_FAILED",
                            message: "screenshot discarded: \(why)"
                        )
                    }
                }
                guard let done = reply else {
                    throw HelperError(code: "HELPER_FAILED", message: "screenshot discarded")
                }
                output = .success(done)
            } else {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                    throw HelperError(code: "HELPER_FAILED", message: "no display")
                }
                // The indicator is ours: keep it out of what the Steward sees.
                let own = content.windows.filter { $0.owningApplication?.processID == ownPid }
                let filter = SCContentFilter(display: display, excludingWindows: own)
                let config = SCStreamConfiguration()
                config.backgroundColor = CGColor.black
                config.width = display.width
                config.height = display.height
                config.showsCursor = true
                let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                let rep = NSBitmapImageRep(cgImage: image)
                guard let png = rep.representation(using: .png, properties: [:]) else {
                    throw HelperError(code: "HELPER_FAILED", message: "could not encode the screenshot")
                }
                output = .success(["pngBase64": png.base64EncodedString()])
            }
        } catch let error as HelperError {
            output = .failure(error)
        } catch {
            output = .failure(HelperError(code: "HELPER_FAILED", message: "screenshot failed: \(error.localizedDescription)"))
        }
        semaphore.signal()
    }
    semaphore.wait()
    switch output {
    case .success(let payload): return payload
    case .failure(let error): throw error
    }
}

// MARK: - Indicator ("Steward in control", "being viewed", and "recording")

final class Indicator: NSObject {
    private struct ControlState {
        let holder: String
        let product: String
        let since: String
        let mode: String?
    }

    private struct ViewingState {
        let since: String
        let viewers: [String]
    }

    private struct RecordingState {
        let recordingId: String
        let label: String
        let since: String
        let holderKind: String
    }

    private var statusItem: NSStatusItem?
    private var borders: [NSWindow] = []
    private var recordingPill: NSPanel?
    private var recordingPillLabel: NSTextField?
    private var controlState: ControlState?
    private var viewingState: ViewingState?
    private var recordingState: RecordingState?
    private var nativeCaptureActive = false

    private static let questionScalar: Unicode.Scalar = "?"

    private static func cleanText(_ raw: String, maxLen: Int) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let scalars = trimmed.unicodeScalars.map { scalar -> Unicode.Scalar in
            isUnsafeDisplayScalar(scalar) ? questionScalar : scalar
        }
        return String(String(String.UnicodeScalarView(scalars)).prefix(maxLen))
    }

    private static func cleanViewers(_ raw: [String]) -> [String] {
        let present = Set(raw)
        var labels: [String] = []
        if present.contains("person") { labels.append("person") }
        if present.contains("steward") { labels.append("Steward") }
        if present.contains("workflow") { labels.append("workflow") }
        return labels
    }

    func show(stewardName: String, since: String, holderKind: String? = nil, mode: String? = nil) {
        let cleanSince = Indicator.cleanText(since, maxLen: 64)
        let cleanMode: String? = (mode == "control" || mode == "viewing" || mode == "recording") ? mode : nil
        if holderKind == "workflow" {
            let name = Indicator.cleanText(stewardName, maxLen: 80)
            controlState = ControlState(
                holder: name.isEmpty ? "FluidGrids" : name,
                product: "FluidGrids",
                since: cleanSince,
                mode: cleanMode
            )
        } else {
            let name = Indicator.cleanText(stewardName, maxLen: 60)
            controlState = ControlState(
                holder: "Steward \(name.isEmpty ? "A Steward" : name)",
                product: "Steward",
                since: cleanSince,
                mode: cleanMode
            )
        }
        render()
    }

    func hide() {
        controlState = nil
        render()
    }

    func showViewing(since: String, viewers: [String]) {
        viewingState = ViewingState(
            since: Indicator.cleanText(since, maxLen: 64),
            viewers: Indicator.cleanViewers(viewers)
        )
        render()
    }

    func hideViewing() {
        viewingState = nil
        render()
    }

    func showRecording(recordingId: String, label: String, since: String, holderKind: String) {
        let cleanLabel = Indicator.cleanText(label, maxLen: 80)
        recordingState = RecordingState(
            recordingId: Indicator.cleanText(recordingId, maxLen: 128),
            label: cleanLabel.isEmpty ? "FluidGrids recording" : cleanLabel,
            since: Indicator.cleanText(since, maxLen: 64),
            holderKind: holderKind == "steward" ? "steward" : "workflow"
        )
        render()
    }

    func hideRecording() {
        recordingState = nil
        render()
    }

    func setNativeCaptureActive(_ active: Bool) {
        nativeCaptureActive = active
        render()
    }

    func isPointInRecordingPill(screenPoint: CGPoint) -> Bool {
        guard let pill = recordingPill, let primary = NSScreen.screens.first else { return false }
        let cocoaPoint = NSPoint(x: screenPoint.x, y: primary.frame.height - screenPoint.y)
        return pill.frame.contains(cocoaPoint)
    }

    func hideAll() {
        controlState = nil
        viewingState = nil
        recordingState = nil
        nativeCaptureActive = false
        teardown()
    }

    private func render() {
        guard controlState != nil || viewingState != nil || recordingState != nil || nativeCaptureActive else {
            teardown()
            return
        }
        if statusItem == nil {
            statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        }
        let menu = NSMenu()
        let borderColor: CGColor
        let stopTitle: String

        let isRecording = recordingState != nil || controlState?.mode == "recording" || nativeCaptureActive
        let activeRecordingLabel: String? = {
            if let rec = recordingState { return rec.label }
            if let control = controlState, control.mode == "recording" { return control.holder }
            if nativeCaptureActive { return "FluidGrids recording" }
            return nil
        }()

        if isRecording, let recLabel = activeRecordingLabel {
            borderColor = NSColor.systemRed.cgColor
            // Always guarantee explicit "recording" notice wording (Low #1).
            let explicitLabel = recLabel.localizedCaseInsensitiveContains("recording")
                ? recLabel
                : "FluidGrids recording (\(recLabel))"
            let bannerText = explicitLabel.hasSuffix("Stop") ? explicitLabel : "\(explicitLabel) — Stop"
            if viewingState != nil {
                statusItem?.button?.title = "● \(bannerText) (being viewed)"
            } else {
                statusItem?.button?.title = "● \(bannerText)"
            }
            let recSince = recordingState?.since ?? controlState?.since ?? ""
            let recHeaderText = recSince.isEmpty ? explicitLabel : "\(explicitLabel) since \(recSince)"
            let recHeader = NSMenuItem(title: recHeaderText, action: nil, keyEquivalent: "")
            recHeader.isEnabled = false
            menu.addItem(recHeader)
            if let control = controlState, recordingState != nil {
                let controlHeader = NSMenuItem(
                    title: "\(control.holder) has controlled this Mac since \(control.since)",
                    action: nil,
                    keyEquivalent: ""
                )
                controlHeader.isEnabled = false
                menu.addItem(controlHeader)
            }
            if let viewing = viewingState {
                let viewed = viewing.viewers.isEmpty
                    ? "being viewed"
                    : "being viewed (\(viewing.viewers.joined(separator: ", ")))"
                let viewText = viewing.since.isEmpty
                    ? "Screen is \(viewed)"
                    : "Screen is \(viewed) since \(viewing.since)"
                let viewHeader = NSMenuItem(title: viewText, action: nil, keyEquivalent: "")
                viewHeader.isEnabled = false
                menu.addItem(viewHeader)
            }
            stopTitle = "Stop recording (kill switch)  ⌃⌥⌘K"
        } else if let viewing = viewingState {
            let viewed = viewing.viewers.isEmpty
                ? "being viewed"
                : "being viewed (\(viewing.viewers.joined(separator: ", ")))"
            borderColor = NSColor.systemPurple.cgColor
            if let control = controlState {
                statusItem?.button?.title = "◉ \(control.holder) in control (being viewed)"
                let controlHeader = NSMenuItem(
                    title: "\(control.holder) has controlled this Mac since \(control.since)",
                    action: nil,
                    keyEquivalent: ""
                )
                controlHeader.isEnabled = false
                menu.addItem(controlHeader)
                let viewText = viewing.since.isEmpty
                    ? "Screen is \(viewed)"
                    : "Screen is \(viewed) since \(viewing.since)"
                let viewHeader = NSMenuItem(title: viewText, action: nil, keyEquivalent: "")
                viewHeader.isEnabled = false
                menu.addItem(viewHeader)
                stopTitle = "Stop \(control.product) (kill switch)  ⌃⌥⌘K"
            } else {
                statusItem?.button?.title = "◉ Screen is being viewed"
                let viewText = viewing.since.isEmpty
                    ? "This Mac is \(viewed)"
                    : "This Mac is \(viewed) since \(viewing.since)"
                let viewHeader = NSMenuItem(title: viewText, action: nil, keyEquivalent: "")
                viewHeader.isEnabled = false
                menu.addItem(viewHeader)
                stopTitle = "Stop live view (kill switch)  ⌃⌥⌘K"
            }
        } else if let control = controlState, control.mode == "viewing" {
            borderColor = NSColor.systemPurple.cgColor
            statusItem?.button?.title = "◉ Screen is being viewed (\(control.holder))"
            let header = NSMenuItem(
                title: "\(control.holder) has viewed this Mac since \(control.since)",
                action: nil,
                keyEquivalent: ""
            )
            header.isEnabled = false
            menu.addItem(header)
            stopTitle = "Stop live view (kill switch)  ⌃⌥⌘K"
        } else if let control = controlState {
            borderColor = NSColor.systemOrange.cgColor
            statusItem?.button?.title = "● \(control.holder) in control"
            let header = NSMenuItem(
                title: "\(control.holder) has controlled this Mac since \(control.since)",
                action: nil,
                keyEquivalent: ""
            )
            header.isEnabled = false
            menu.addItem(header)
            stopTitle = "Stop \(control.product) (kill switch)  ⌃⌥⌘K"
        } else {
            teardown()
            return
        }

        menu.addItem(.separator())
        let stop = NSMenuItem(title: stopTitle, action: #selector(stopPressed), keyEquivalent: "")
        stop.target = self
        menu.addItem(stop)
        statusItem?.menu = menu

        if borders.isEmpty {
            for screen in NSScreen.screens {
                let window = NSWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
                window.isOpaque = false
                window.backgroundColor = .clear
                window.level = .screenSaver
                window.ignoresMouseEvents = true
                window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
                let view = NSView(frame: NSRect(origin: .zero, size: screen.frame.size))
                view.wantsLayer = true
                view.layer?.borderColor = borderColor
                view.layer?.borderWidth = 4
                window.contentView = view
                window.orderFrontRegardless()
                borders.append(window)
            }
        } else {
            for window in borders {
                window.contentView?.layer?.borderColor = borderColor
            }
        }

        if isRecording, let recLabel = activeRecordingLabel {
            let pillText = recLabel.hasSuffix("— Stop")
                ? String(recLabel.dropLast("— Stop".count)).trimmingCharacters(in: .whitespaces)
                : recLabel
            updateRecordingPill(label: pillText.isEmpty ? "FluidGrids recording" : pillText)
        } else {
            hideRecordingPill()
        }
    }

    private func updateRecordingPill(label: String) {
        if let existingLabel = recordingPillLabel {
            existingLabel.stringValue = "● \(label)"
            recordingPill?.orderFrontRegardless()
            return
        }
        guard let primary = NSScreen.screens.first else { return }
        let pillWidth: CGFloat = 320
        let pillHeight: CGFloat = 34
        let visible = primary.visibleFrame
        let rect = NSRect(
            x: visible.midX - pillWidth / 2,
            y: visible.maxY - pillHeight - 10,
            width: pillWidth,
            height: pillHeight
        )
        let panel = NSPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.level = .screenSaver
        panel.ignoresMouseEvents = false
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.isFloatingPanel = true
        panel.becomesKeyOnlyIfNeeded = true
        panel.isReleasedWhenClosed = false
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]

        let container = NSView(frame: NSRect(origin: .zero, size: rect.size))
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor.systemRed.withAlphaComponent(0.92).cgColor
        container.layer?.cornerRadius = pillHeight / 2

        let textField = NSTextField(labelWithString: "● \(label)")
        textField.textColor = .white
        textField.font = NSFont.systemFont(ofSize: 13, weight: .semibold)
        textField.lineBreakMode = .byTruncatingTail
        textField.frame = NSRect(x: 14, y: 8, width: pillWidth - 94, height: 18)
        container.addSubview(textField)

        let stopButton = NSButton(title: "Stop", target: self, action: #selector(stopPressed))
        stopButton.bezelStyle = .rounded
        stopButton.frame = NSRect(x: pillWidth - 74, y: 4, width: 64, height: 26)
        container.addSubview(stopButton)

        panel.contentView = container
        panel.orderFrontRegardless()
        recordingPill = panel
        recordingPillLabel = textField
    }

    private func hideRecordingPill() {
        recordingPill?.orderOut(nil)
        recordingPill = nil
        recordingPillLabel = nil
    }

    private func teardown() {
        if let item = statusItem { NSStatusBar.system.removeStatusItem(item) }
        statusItem = nil
        for window in borders { window.orderOut(nil) }
        borders = []
        hideRecordingPill()
    }

    @objc func stopPressed() {
        // Advance kill epoch and immediately halt native capture locally before
        // notifying the host so no already-queued start can re-arm (H5 / M2 / M3).
        let epoch = bumpKillEpoch()
        inputRecorder.stop()
        pointPicker.stopAll()
        hideRecording()
        DispatchQueue.global(qos: .userInitiated).async {
            emit(["event": "kill", "source": "menu", "killEpoch": Int(truncatingIfNeeded: epoch)])
        }
    }
}

let indicator = Indicator()

/// Control-Option-Command-K presses the kill switch from anywhere.
///
/// A Carbon hot key needs no privacy permission. The earlier NSEvent global
/// monitor needed Accessibility and, when it was installed before the grant,
/// stayed dead until the helper restarted (BOFF-17995).
var killHotKey: EventHotKeyRef?

func installKillHotkey() {
    var pressed = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
    let handlerStatus = InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
        // Advance kill epoch and immediately halt native capture locally before
        // notifying the host so no already-queued start can re-arm (H5 / M2 / M3).
        let epoch = bumpKillEpoch()
        inputRecorder.stop()
        pointPicker.stopAll()
        indicator.hideRecording()
        DispatchQueue.global(qos: .userInitiated).async {
            emit(["event": "kill", "source": "hotkey", "killEpoch": Int(truncatingIfNeeded: epoch)])
        }
        return noErr
    }, 1, &pressed, nil, nil)
    // 'VDKH': this helper's hot key signature.
    let id = EventHotKeyID(signature: OSType(0x5644_4B48), id: 1)
    let modifiers = UInt32(controlKey | optionKey | cmdKey)
    let status = RegisterEventHotKey(UInt32(kVK_ANSI_K), modifiers, id, GetApplicationEventTarget(), 0, &killHotKey)
    if handlerStatus != noErr || status != noErr {
        // stderr goes nowhere under LaunchServices: tell the plugin, which logs it.
        emit(["event": "warning", "message": "the kill hotkey Control-Option-Command-K could not be registered (\(handlerStatus), \(status)); use Stop Steward in the menu bar or `vibe desk kill`"])
    }
}

// MARK: - Dispatch

/// Requests the plugin cancelled. Written by the reader thread as soon as a
/// cancel arrives (not queued behind the request it cancels), read by the
/// work queue between steps.
var cancelled = Set<Int>()
let cancelLock = NSLock()
var currentRequest = 0

func markCancelled(_ id: Int) {
    cancelLock.lock()
    cancelled.insert(id)
    cancelLock.unlock()
    pointPicker.cancel(requestId: id)
}

func isCancelled(_ id: Int) -> Bool {
    cancelLock.lock()
    defer { cancelLock.unlock() }
    return cancelled.contains(id)
}

/// Forget a cancel once its request is done. True when it was cancelled.
func clearCancelled(_ id: Int) -> Bool {
    cancelLock.lock()
    defer { cancelLock.unlock() }
    return cancelled.remove(id) != nil
}
let work = DispatchQueue(label: "vibe.desk.helper")

func onMain<T>(_ body: () throws -> T) throws -> T {
    if Thread.isMainThread { return try body() }
    return try DispatchQueue.main.sync(execute: body)
}

func handle(_ id: Int, _ method: String, _ params: [String: Any], queuedKillEpoch: UInt64) {
    defer { appScope = nil }
    do {
        // The app scope holds for this request only (BOFF-18648).
        appScope = try parseScope(params)
        let result: Any?
        switch method {
        case "permissions": result = permissionState()
        case "requestPermissions":
            result = requestPermissions(
                (params["permissions"] as? [String]) ?? [],
                openSettings: (params["openSettings"] as? Bool) ?? false
            )
        case "screenshot": result = try screenshot()
        case "snapshot": result = try snapshot()
        case "click":
            try click((params["target"] as? [String: Any]) ?? [:], button: (params["button"] as? String) ?? "left", count: (params["count"] as? Int) ?? 1)
            result = nil
        case "type":
            let expectedWindow: ExpectedWindowBinding?
            if params.keys.contains("expectedWindow") {
                guard let parsedBinding = parseExpectedWindowBinding(params["expectedWindow"]) else {
                    throw HelperError(
                        code: "UNEXPECTED_WINDOW",
                        message: "malformed expectedWindow binding; refusing to type",
                        detail: ["reason": "malformed_binding"]
                    )
                }
                expectedWindow = parsedBinding
            } else {
                expectedWindow = nil
            }
            try typeText(
                (params["text"] as? String) ?? "",
                target: params["target"] as? [String: Any],
                expectedWindow: expectedWindow
            )
            result = nil
        case "key":
            try pressKeys((params["keys"] as? [String]) ?? [])
            result = nil
        case "scroll":
            try scroll(params["target"] as? [String: Any], dx: Int32((params["dx"] as? Int) ?? 0), dy: Int32((params["dy"] as? Int) ?? 0))
            result = nil
        case "focusWindow":
            let name = (params["app"] as? String) ?? ""
            try focusWindow(name, params["title"] as? String)
            result = findApp(name).map(appInfo)
        case "activeApp":
            try requireAccessibility()
            result = NSWorkspace.shared.frontmostApplication.map(appInfo)
        case "indicator":
            if let state = params["state"] as? [String: Any], let name = state["stewardName"] as? String {
                let since = (state["since"] as? String) ?? ""
                let holderKind = state["holderKind"] as? String
                let mode = state["mode"] as? String
                try onMain { indicator.show(stewardName: name, since: since, holderKind: holderKind, mode: mode) }
            } else {
                try onMain { indicator.hide() }
            }
            result = nil
        case "viewing":
            if let state = params["state"] as? [String: Any] {
                let since = (state["since"] as? String) ?? ""
                let viewers = (state["viewers"] as? [String]) ?? []
                try onMain { indicator.showViewing(since: since, viewers: viewers) }
            } else {
                try onMain { indicator.hideViewing() }
            }
            result = nil
        case "recording":
            if let state = params["state"] as? [String: Any] {
                let recordingId = (state["recordingId"] as? String) ?? ""
                let label = (state["label"] as? String) ?? "FluidGrids recording"
                let since = (state["since"] as? String) ?? ""
                let holderKind = (state["holderKind"] as? String) ?? "workflow"
                try onMain {
                    indicator.showRecording(
                        recordingId: recordingId,
                        label: label,
                        since: since,
                        holderKind: holderKind
                    )
                }
            } else {
                try onMain { indicator.hideRecording() }
            }
            result = nil
        case "record_start":
            result = try inputRecorder.start(expectedKillEpoch: queuedKillEpoch)
        case "record_stop":
            inputRecorder.stop()
            result = nil
        default:
            // Desk contract v3 (V3.swift).
            guard let v3 = try handleV3(method, params) else {
                throw HelperError(code: "UNSUPPORTED", message: "unknown method \(method)")
            }
            result = v3
        }
        if clearCancelled(id) { return }
        reply(id, .success(result))
    } catch let error as HelperError {
        if clearCancelled(id) { return }
        reply(id, .failure(error))
    } catch {
        if clearCancelled(id) { return }
        reply(id, .failure(HelperError(code: "HELPER_FAILED", message: error.localizedDescription)))
    }
}

func teardownAndExit() -> Never {
    // Run bounded main-thread teardown so shutdown/EOF never hangs indefinitely (M2).
    let done = DispatchSemaphore(value: 0)
    DispatchQueue.main.async {
        inputRecorder.stop()
        pointPicker.stopAll(allowDrain: false)
        indicator.hideAll()
        done.signal()
    }
    _ = done.wait(timeout: .now() + 0.5)
    exit(0)
}

func readLoop(_ reader: LineReader) {
    while let line = reader.next() {
        guard let data = line.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? Int,
              let method = object["method"] as? String else { continue }
        let params: [String: Any]
        if let rawParams = object["params"] {
            guard let dict = rawParams as? [String: Any] else {
                replyAsync(id, .failure(HelperError(code: "HELPER_FAILED", message: "request params must be an object")))
                continue
            }
            params = dict
        } else {
            params = [:]
        }
        if method == "shutdown" { teardownAndExit() }
        if method == "cancel" {
            if let target = params["target"] as? Int { markCancelled(target) }
            continue
        }
        if method == "pick_point" {
            let queuedKillEpoch = currentKillEpoch()
            if let rawEpoch = params["expectedKillEpoch"] {
                guard let num = rawEpoch as? NSNumber,
                      CFGetTypeID(num) != CFBooleanGetTypeID(),
                      let expected = rawEpoch as? Int,
                      expected >= 0,
                      UInt64(expected) == queuedKillEpoch else {
                    replyAsync(id, .failure(HelperError(code: "CANCELLED", message: "stopped by local kill switch")))
                    continue
                }
            }
            guard let rawTimeout = params["timeoutMs"] as? NSNumber,
                  CFGetTypeID(rawTimeout) != CFBooleanGetTypeID(),
                  let timeoutMs = params["timeoutMs"] as? Int,
                  timeoutMs >= 1 && timeoutMs <= 119_000 else {
                replyAsync(id, .failure(HelperError(code: "HELPER_FAILED", message: "pick_point requires integer timeoutMs in 1..119000")))
                continue
            }
            let scope: Set<String>?
            do {
                scope = try parseScope(params)
            } catch let error as HelperError {
                replyAsync(id, .failure(error))
                continue
            } catch {
                replyAsync(id, .failure(HelperError(code: "HELPER_FAILED", message: error.localizedDescription)))
                continue
            }
            pointPicker.start(requestId: id, timeoutMs: timeoutMs, scope: scope, expectedKillEpoch: queuedKillEpoch)
            continue
        }
        let queuedKillEpoch = currentKillEpoch()
        work.async {
            currentRequest = id
            // Cancelled while it waited its turn: never act on it late.
            if clearCancelled(id) { return }
            handle(id, method, params, queuedKillEpoch: queuedKillEpoch)
        }
    }
    // The plugin closed the connection (or stdin): the agent is gone.
    teardownAndExit()
}

// A write to a connection the plugin closed must end in exit(0), not SIGPIPE.
signal(SIGPIPE, SIG_IGN)

if let socketPath = argument("--socket") {
    guard let fd = connectSocket(socketPath) else {
        FileHandle.standardError.write(Data("vibe-desk-macos-helper: cannot connect to the desk plugin\n".utf8))
        exit(1)
    }
    inputFd = fd
    outputFd = fd
    // Protocol 3 (BOFF-19528): helper enforces atomic `expectedWindow`,
    // generation-scoped `record_start`/`record_stop`, click-swallowing
    // `pick_point`, and independent `recording` indicator.
    emit(["hello": ["token": argument("--token") ?? "", "pid": Int(getpid()), "protocol": 3]])
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
installKillHotkey()
let reader = LineReader(fd: inputFd)
Thread.detachNewThread { readLoop(reader) }
app.run()
