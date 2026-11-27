// vibe-desk-macos-helper: the macOS half of @vibecontrols/vibe-plugin-desk-macos
// (BOFF-16565).
//
// It reads one JSON request per line on stdin and answers one JSON line per
// request on stdout (protocol: src/native.ts). It also writes unsolicited
// event lines, `{"event":"kill","source":"menu"}`, when the person presses
// "Stop Steward" in the menu bar or the kill-switch hotkey
// (Control-Option-Command-K).
//
//   Accessibility API  snapshots (AXUIElement tree), focus, AXPress
//   CGEvent            mouse, keyboard and scroll input
//   ScreenCaptureKit   screenshots (macOS 14+), with the indicator excluded
//   AppKit             the "Steward in control" menu bar item and border
//
// Secure text fields are never read: their values are not put in snapshots.
// The helper keeps no state across runs and writes nothing to disk.

import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

// MARK: - Output

let outputLock = NSLock()

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: []) else { return }
    outputLock.lock()
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data([0x0A]))
    outputLock.unlock()
}

struct HelperError: Error {
    let code: String
    let message: String
    var permission: String? = nil
}

func reply(_ id: Int, _ result: Result<Any?, HelperError>) {
    switch result {
    case .success(let value):
        emit(["id": id, "ok": true, "result": value ?? NSNull()])
    case .failure(let error):
        var body: [String: Any] = ["code": error.code, "message": error.message]
        if let permission = error.permission { body["permission"] = permission }
        emit(["id": id, "ok": false, "error": body])
    }
}

// MARK: - Permissions

func permissionState() -> [String: Any] {
    ["accessibility": AXIsProcessTrusted(), "screenRecording": CGPreflightScreenCaptureAccess()]
}

func requestPermissions(_ names: [String]) -> [String: Any] {
    if names.contains("accessibility") && !AXIsProcessTrusted() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        _ = AXIsProcessTrustedWithOptions(options)
        openSettings("Privacy_Accessibility")
    }
    if names.contains("screenRecording") && !CGPreflightScreenCaptureAccess() {
        _ = CGRequestScreenCaptureAccess()
        openSettings("Privacy_ScreenCapture")
    }
    return permissionState()
}

func openSettings(_ anchor: String) {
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
            ((app.localizedName?.lowercased() == wanted) || (app.bundleIdentifier?.lowercased() == wanted))
    }
}

// MARK: - Accessibility tree

/// Refs from the last snapshot. Valid until the next one.
var refs: [String: AXUIElement] = [:]
let maxNodes = 2_000
let maxDepth = 12

func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
    var value: AnyObject?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func snapshot() throws -> [String: Any] {
    try requireAccessibility()
    refs = [:]
    guard let front = NSWorkspace.shared.frontmostApplication else {
        return ["app": NSNull(), "nodes": []]
    }
    let root = AXUIElementCreateApplication(front.processIdentifier)
    var count = 0
    func walk(_ element: AXUIElement, _ depth: Int) -> [String: Any]? {
        if count >= maxNodes || depth > maxDepth { return nil }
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
            let mapped = children.compactMap { walk($0, depth + 1) }
            if !mapped.isEmpty { node["children"] = mapped }
        }
        return node
    }
    let nodes = walk(root, 0).map { [$0] } ?? []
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

/// The screen point a target resolves to, and the element when it is a ref.
func resolve(_ target: [String: Any]) throws -> (CGPoint, AXUIElement?) {
    switch target["by"] as? String {
    case "point":
        guard let x = target["x"] as? Double, let y = target["y"] as? Double else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "point target without x and y")
        }
        return (CGPoint(x: x, y: y), nil)
    case "ref":
        guard let ref = target["ref"] as? String, let element = refs[ref], let rect = frame(of: element) else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "ref is not in the last snapshot; take a new snapshot")
        }
        return (CGPoint(x: rect.midX, y: rect.midY), element)
    case "window":
        guard let app = target["app"] as? String else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "window target without app")
        }
        let window = try focusWindow(app, target["title"] as? String)
        guard let rect = frame(of: window) else {
            throw HelperError(code: "TARGET_NOT_FOUND", message: "the window of \(app) has no frame")
        }
        return (CGPoint(x: rect.midX, y: rect.midY), nil)
    default:
        throw HelperError(code: "TARGET_NOT_FOUND", message: "unknown target")
    }
}

@discardableResult
func focusWindow(_ name: String, _ title: String?) throws -> AXUIElement {
    try requireAccessibility()
    guard let app = findApp(name) else {
        throw HelperError(code: "TARGET_NOT_FOUND", message: "\(name) is not running")
    }
    app.activate()
    let axApp = AXUIElementCreateApplication(app.processIdentifier)
    let windows = (attribute(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    let match = windows.first { window in
        guard let title else { return true }
        return ((attribute(window, kAXTitleAttribute) as? String) ?? "").localizedCaseInsensitiveContains(title)
    }
    guard let window = match else {
        throw HelperError(code: "TARGET_NOT_FOUND", message: "no window of \(name)\(title.map { " titled \($0)" } ?? "")")
    }
    AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    return window
}

// MARK: - Input

let source = CGEventSource(stateID: .hidSystemState)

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
        for type in [down, up] {
            let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: mouseButton)
            event?.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
            event?.post(tap: .cghidEventTap)
        }
    }
}

func typeText(_ text: String, target: [String: Any]?) throws {
    try requireAccessibility()
    if let target {
        let (_, element) = try resolve(target)
        if let element {
            AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        }
    }
    // CGEvent carries at most 20 UTF-16 units per event.
    let units = Array(text.utf16)
    var index = 0
    while index < units.count {
        if cancelled.contains(currentRequest) { throw HelperError(code: "CANCELLED", message: "cancelled") }
        let chunk = Array(units[index..<min(index + 20, units.count)])
        for keyDown in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: keyDown)
            event?.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
            event?.post(tap: .cghidEventTap)
        }
        index += 20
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
    for code in codes {
        for keyDown in [true, false] {
            let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: keyDown)
            event?.flags = flags
            event?.post(tap: .cghidEventTap)
        }
    }
}

func scroll(_ target: [String: Any]?, dx: Int32, dy: Int32) throws {
    try requireAccessibility()
    if let target {
        let (point, _) = try resolve(target)
        CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left)?.post(tap: .cghidEventTap)
    }
    CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)?.post(tap: .cghidEventTap)
}

// MARK: - Screenshot

func screenshot() throws -> [String: Any] {
    if !CGPreflightScreenCaptureAccess() {
        throw HelperError(code: "PERMISSION_DENIED", message: "Screen Recording access is off", permission: "screenRecording")
    }
    let semaphore = DispatchSemaphore(value: 0)
    var output: Result<Data, HelperError> = .failure(HelperError(code: "HELPER_FAILED", message: "no screenshot"))
    Task {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
                throw HelperError(code: "HELPER_FAILED", message: "no display")
            }
            // The indicator is ours: keep it out of what the Steward sees.
            let ownPid = ProcessInfo.processInfo.processIdentifier
            let own = content.windows.filter { $0.owningApplication?.processID == ownPid }
            let filter = SCContentFilter(display: display, excludingWindows: own)
            let config = SCStreamConfiguration()
            config.width = display.width
            config.height = display.height
            config.showsCursor = true
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            let rep = NSBitmapImageRep(cgImage: image)
            guard let png = rep.representation(using: .png, properties: [:]) else {
                throw HelperError(code: "HELPER_FAILED", message: "could not encode the screenshot")
            }
            output = .success(png)
        } catch let error as HelperError {
            output = .failure(error)
        } catch {
            output = .failure(HelperError(code: "HELPER_FAILED", message: "screenshot failed: \(error.localizedDescription)"))
        }
        semaphore.signal()
    }
    semaphore.wait()
    switch output {
    case .success(let png): return ["pngBase64": png.base64EncodedString()]
    case .failure(let error): throw error
    }
}

// MARK: - Indicator ("Steward in control")

final class Indicator: NSObject {
    private var statusItem: NSStatusItem?
    private var borders: [NSWindow] = []

    func show(stewardName: String, since: String) {
        if statusItem == nil {
            statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        }
        statusItem?.button?.title = "● Steward \(stewardName) in control"
        let menu = NSMenu()
        let header = NSMenuItem(title: "Steward \(stewardName) has controlled this Mac since \(since)", action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)
        menu.addItem(.separator())
        let stop = NSMenuItem(title: "Stop Steward (kill switch)  ⌃⌥⌘K", action: #selector(stopPressed), keyEquivalent: "")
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
                view.layer?.borderColor = NSColor.systemOrange.cgColor
                view.layer?.borderWidth = 4
                window.contentView = view
                window.orderFrontRegardless()
                borders.append(window)
            }
        }
    }

    func hide() {
        if let item = statusItem { NSStatusBar.system.removeStatusItem(item) }
        statusItem = nil
        for window in borders { window.orderOut(nil) }
        borders = []
    }

    @objc func stopPressed() {
        emit(["event": "kill", "source": "menu"])
    }
}

let indicator = Indicator()

/// Control-Option-Command-K presses the kill switch from anywhere.
func installKillHotkey() {
    let wanted: NSEvent.ModifierFlags = [.control, .option, .command]
    NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { event in
        if event.modifierFlags.intersection(.deviceIndependentFlagsMask) == wanted && event.keyCode == 40 {
            emit(["event": "kill", "source": "hotkey"])
        }
    }
}

// MARK: - Dispatch

var cancelled = Set<Int>()
var currentRequest = 0
let work = DispatchQueue(label: "vibe.desk.helper")

func onMain<T>(_ body: () throws -> T) throws -> T {
    if Thread.isMainThread { return try body() }
    return try DispatchQueue.main.sync(execute: body)
}

func handle(_ id: Int, _ method: String, _ params: [String: Any]) {
    do {
        let result: Any?
        switch method {
        case "permissions": result = permissionState()
        case "requestPermissions": result = requestPermissions((params["permissions"] as? [String]) ?? [])
        case "screenshot": result = try screenshot()
        case "snapshot": result = try snapshot()
        case "click":
            try click((params["target"] as? [String: Any]) ?? [:], button: (params["button"] as? String) ?? "left", count: (params["count"] as? Int) ?? 1)
            result = nil
        case "type":
            try typeText((params["text"] as? String) ?? "", target: params["target"] as? [String: Any])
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
                try onMain { indicator.show(stewardName: name, since: since) }
            } else {
                try onMain { indicator.hide() }
            }
            result = nil
        default:
            throw HelperError(code: "UNSUPPORTED", message: "unknown method \(method)")
        }
        if cancelled.remove(id) != nil { return }
        reply(id, .success(result))
    } catch let error as HelperError {
        if cancelled.remove(id) != nil { return }
        reply(id, .failure(error))
    } catch {
        reply(id, .failure(HelperError(code: "HELPER_FAILED", message: error.localizedDescription)))
    }
}

func readLoop() {
    while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["id"] as? Int,
              let method = object["method"] as? String else { continue }
        let params = (object["params"] as? [String: Any]) ?? [:]
        if method == "shutdown" { exit(0) }
        if method == "cancel" {
            if let target = params["target"] as? Int { work.async { cancelled.insert(target) } }
            continue
        }
        work.async {
            currentRequest = id
            handle(id, method, params)
        }
    }
    // stdin closed: the agent is gone.
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
installKillHotkey()
Thread.detachNewThread(readLoop)
app.run()
