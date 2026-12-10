// Desk contract v3 in the macOS desk helper (P2-05m, BOFF-18582; fluidgrids-specs
// product/specs/rpa/contracts/desk-contract-v3.md).
//
// What this file adds to the helper protocol (main.swift dispatches here):
//
//   find, get, invoke, setValue, toggle, select, expand   elements, by ref,
//                                                         point, window or an
//                                                         `ax` selector
//   listWindows, openApp, closeApp, windowState           windows and apps
//   highlight                                             an outline, never acts
//   treeSnapshot                                          the desk-tree-v1 tree
//   session                                               the Aqua session
//
// Rules the code below keeps:
//
//   - One match or nothing. An action on a target that resolves to no element
//     fails TARGET_NOT_FOUND with detail.matches = 0; to several, with
//     detail.matches = n and up to five candidates. Nothing is acted on then.
//   - A selector matches exactly: the window by its conditions, then path[0]
//     among the window's direct children, path[1] among their children, and
//     so on. `index` counts among the siblings that match the node's other
//     conditions. Nothing is guessed.
//   - A secure text field's value is never read: not in matches, `get`,
//     attributes or trees, and `set_value` refuses it.
//   - `open_app` opens only an application registered on the Mac, by bundle
//     id or by its name in the standard Applications folders. Never a path or
//     a command line. Arguments are documents (absolute paths of existing
//     files, or http and https URLs) handed to the app by LaunchServices,
//     never a shell. Terminal emulators and script editors are refused: they
//     are a command line by another name, and shell steps have their own
//     gate (document 26, DR5b).
//   - `close_app` is polite (NSRunningApplication.terminate, or the window's
//     close button). There is no forced kill.
//   - Every action here checks the session first: a locked screen, or a
//     session that is not on the console, answers DESK_UNAVAILABLE with
//     detail.reason, before anything is read or touched.

import AppKit
import ApplicationServices
import CoreGraphics
import DeskHelperCore
import Foundation

// MARK: - Limits (mirrored in src/v3.ts)

let v3MaxPath = 32
let v3MaxFind = 50
let v3MaxCandidates = 5
let v3MaxWindows = 200
let v3MaxTreeNodes = 5_000
let v3DefaultTreeNodes = 2_000
let v3MaxTreeDepth = 64
let v3MaxValueChars = 2_000
let v3MaxAttributes = 32
/// The longest string a selector node holds (contract section 4).
let v3MaxSelectorString = 256
let v3MaxHighlightMs = 3_000
/// The most elements one selector level may hold before the walk stops.
let v3MaxLevelElements = 5_000
/// How long one AX call to another app may block.
let v3AxTimeout: Float = 2.0
/// How long `open_app` waits for a window when `waitForTitle` is absent.
let v3OpenWaitSeconds = 10.0
/// How long `open_app` waits for a new window of an app that was already running.
let v3OpenWaitRunningSeconds = 2.0
/// The hard cap of `open_app` with `waitForTitle` (the guard's timeout is shorter).
let v3OpenWaitTitleSeconds = 120.0

/// Apps `open_app` never starts: command lines by another name.
let v3RefusedApps: Set<String> = [
    "com.apple.terminal",
    "com.apple.scripteditor2",
    "com.apple.automator",
    "com.apple.shortcuts",
    "com.googlecode.iterm2",
    "dev.warp.warp-stable",
    "net.kovidgoyal.kitty",
    "org.alacritty",
    "io.alacritty",
    "com.mitchellh.ghostty",
    "com.github.wez.wezterm",
    "co.zeit.hyper",
    "com.vibecontrols.desk-helper",
    // Opens any document in its default app, a script included.
    "com.apple.finder",
    "org.python.pythonlauncher",
]

/// Documents `open_app` never hands over: scripts and executables would run
/// in whatever app opens them by default.
let v3RefusedDocumentExtensions: Set<String> = [
    "app", "command", "tool", "terminal", "sh", "bash", "zsh", "csh", "ksh", "fish",
    "py", "pyc", "rb", "pl", "php", "js", "mjs", "ts", "scpt", "scptd", "applescript",
    "workflow", "shortcut", "pkg", "mpkg", "dmg", "jar", "exe",
]

// MARK: - Errors

func notFound(_ message: String, matches: Int = 0, candidates: [[String: Any]] = []) -> HelperError {
    var detail: [String: Any] = ["matches": matches]
    if !candidates.isEmpty { detail["candidates"] = candidates }
    return HelperError(code: "TARGET_NOT_FOUND", message: message, detail: detail)
}

func unsupported(_ message: String) -> HelperError {
    HelperError(code: "UNSUPPORTED_ON_DESK", message: message)
}

func checkCancelled() throws {
    if isCancelled(currentRequest) { throw HelperError(code: "CANCELLED", message: "cancelled") }
}

// MARK: - Session (contract section 9)

struct SessionState {
    let present: Bool
    let locked: Bool
    let onConsole: Bool
    let user: String?
}

/// Strict CFBoolean extractor: rejects plain NSNumber/Int/String values that
/// Swift's `as? Bool` would otherwise bridge truthily (M2).
func strictCFBool(_ raw: Any?) -> Bool? {
    guard let num = raw as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else {
        return nil
    }
    return num.boolValue
}

func sessionState() -> SessionState {
    guard let raw = CGSessionCopyCurrentDictionary() as NSDictionary? else {
        return SessionState(present: false, locked: true, onConsole: false, user: nil)
    }
    // Fail closed on missing, indeterminate, or non-CFBoolean session state (M2).
    // Note: macOS omits "CGSSessionScreenIsLocked" when unlocked and sets it to
    // CFBoolean true when locked; if present with a non-CFBoolean type, fail closed.
    let locked: Bool
    if let rawLocked = raw["CGSSessionScreenIsLocked"] {
        locked = strictCFBool(rawLocked) ?? true
    } else {
        locked = false
    }
    let onConsole = strictCFBool(raw[kCGSessionOnConsoleKey]) == true
    let loginDone = strictCFBool(raw[kCGSessionLoginDoneKey]) == true
    let user = raw[kCGSessionUserNameKey] as? String
    return SessionState(present: loginDone, locked: locked, onConsole: onConsole, user: user)
}

func session() -> [String: Any] {
    let state = sessionState()
    let main = CGMainDisplayID()
    let bounds = CGDisplayBounds(main)
    // The mode's pixel width: CGDisplayPixelsWide answers points in a scaled (Retina) mode.
    let pixels = CGDisplayCopyDisplayMode(main).map { $0.pixelWidth } ?? Int(bounds.width)
    let scale = bounds.width > 0 ? Double(pixels) / Double(bounds.width) : 1
    var result: [String: Any] = [
        "present": state.present,
        "locked": state.locked,
        "onConsole": state.onConsole,
        "width": Int(bounds.width.rounded()),
        "height": Int(bounds.height.rounded()),
        "scale": scale > 0 ? scale : 1,
        "permissions": permissionState(),
    ]
    if let user = state.user { result["user"] = user }
    return result
}

/// Every v3 action checks the session before it reads or touches anything.
func requireUsableSession() throws {
    let state = sessionState()
    if !state.present {
        throw HelperError(code: "DESK_UNAVAILABLE", message: "no one is logged in to this Mac's screen", detail: ["reason": "no_session"])
    }
    if !state.onConsole {
        throw HelperError(code: "DESK_UNAVAILABLE", message: "the desk's session is not the one on the screen (another user is switched in)", detail: ["reason": "not_on_console"])
    }
    if state.locked {
        throw HelperError(code: "DESK_UNAVAILABLE", message: "this Mac's screen is locked", detail: ["reason": "locked"])
    }
}

func v3Prepare() throws {
    try requireAccessibility()
    try requireUsableSession()
}

// MARK: - Element facts

func stringAttribute(_ element: AXUIElement, _ name: String) -> String? {
    attribute(element, name) as? String
}

func boolAttribute(_ element: AXUIElement, _ name: String) -> Bool? {
    attribute(element, name) as? Bool
}

func roleOf(_ element: AXUIElement) -> String {
    stringAttribute(element, kAXRoleAttribute) ?? "AXUnknown"
}

func isSecure(_ element: AXUIElement) -> Bool {
    roleOf(element) == "AXSecureTextField" || stringAttribute(element, kAXSubroleAttribute) == "AXSecureTextField"
}

/// The element's name: its title, else its description, else (static text
/// only) its text. The same name is matched by a selector's `name`.
func nameOf(_ element: AXUIElement) -> String? {
    for key in [kAXTitleAttribute, kAXDescriptionAttribute] {
        if let text = stringAttribute(element, key), !text.isEmpty { return text }
    }
    if roleOf(element) == "AXStaticText", let text = stringAttribute(element, kAXValueAttribute), !text.isEmpty {
        return String(text.prefix(v3MaxValueChars))
    }
    return nil
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? []
}

/// True while the element still exists in its app.
func isAlive(_ element: AXUIElement) -> Bool {
    var value: AnyObject?
    let status = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &value)
    return status == .success
}

/// A value safe to show: never a secure field's, text capped.
func safeValue(_ element: AXUIElement) -> Any? {
    if isSecure(element) { return nil }
    let raw = attribute(element, kAXValueAttribute)
    if let text = raw as? String { return String(text.prefix(v3MaxValueChars)) }
    if let number = raw as? NSNumber {
        // A CFBoolean bridges to NSNumber too: keep it a Bool.
        if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue }
        return number.doubleValue
    }
    return nil
}

func boundsDict(_ rect: CGRect) -> [String: Int] {
    ["x": Int(rect.origin.x.rounded()), "y": Int(rect.origin.y.rounded()), "w": Int(rect.width.rounded()), "h": Int(rect.height.rounded())]
}

/// The window an element belongs to, or the element itself when it is one.
func windowOf(_ element: AXUIElement) -> AXUIElement? {
    if roleOf(element) == "AXWindow" { return element }
    guard let window = attribute(element, kAXWindowAttribute) else { return nil }
    // kAXWindowAttribute always holds an AXUIElement.
    return (window as! AXUIElement)
}

func displaysUnion() -> [CGRect] {
    var count: UInt32 = 0
    CGGetActiveDisplayList(0, nil, &count)
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    CGGetActiveDisplayList(count, &ids, &count)
    return ids.prefix(Int(count)).map { CGDisplayBounds($0) }
}

/// Facts a walk over many elements reads once instead of per element.
struct VisibilityContext {
    /// Whether the elements' window is minimised; nil to read it per element.
    var minimized: Bool?
    var displays: [CGRect]
}

func isVisible(_ element: AXUIElement, _ rect: CGRect?, _ context: VisibilityContext? = nil) -> Bool {
    guard let rect, rect.width > 0, rect.height > 0 else { return false }
    let minimized = context?.minimized ?? windowOf(element).map { boolAttribute($0, kAXMinimizedAttribute) == true } ?? false
    if minimized { return false }
    return (context?.displays ?? displaysUnion()).contains { $0.intersects(rect) }
}

func pidOf(_ element: AXUIElement) -> pid_t {
    var pid: pid_t = 0
    AXUIElementGetPid(element, &pid)
    return pid
}

func appKey(_ app: NSRunningApplication) -> String {
    app.bundleIdentifier ?? app.localizedName ?? "pid \(app.processIdentifier)"
}

// MARK: - Refs (shared with the v2 snapshot)

/// v3 refs ("a1", "a2", ...) are numbered for the helper's lifetime and
/// never reused, so a stale ref is TARGET_NOT_FOUND, never another element.
/// The version 2 snapshot keeps its own "e1", "e2", ... numbering.
var v3RefCounter = 0

/// Give an element a ref, valid until the next snapshot or find.
func addRef(_ element: AXUIElement) -> String {
    v3RefCounter += 1
    let ref = "a\(v3RefCounter)"
    refs[ref] = element
    return ref
}

/// Forget every ref (a snapshot or find starts a new set).
func resetRefs() {
    refs = [:]
}

// MARK: - Matches (contract section 5.1)

/// A selector node that finds `element` among its parent's children.
func selectorNode(for element: AXUIElement, among siblings: [AXUIElement]) -> [String: Any] {
    var node: [String: Any] = ["role": roleOf(element)]
    // "_NS:<n>" identifiers are made up by Interface Builder for one build of
    // an app: a selector keeps the name instead.
    if let id = stringAttribute(element, "AXIdentifier"), !id.isEmpty, !id.hasPrefix("_NS:"), id.count <= v3MaxSelectorString {
        node["automationId"] = id
    } else if let name = nameOf(element), name.count <= v3MaxSelectorString {
        // A longer name cannot be matched exactly: role and index find it.
        node["name"] = name
    }
    let same = siblings.filter { nodeMatches($0, node) }
    if same.count > 1, let index = same.firstIndex(where: { CFEqual($0, element) }) {
        node["index"] = index
    }
    return node
}

/// The selector that finds `element` on its own, from its window down. Nil
/// when the element is not inside a window within 32 levels.
func selectorFor(_ element: AXUIElement) -> [String: Any]? {
    var path: [[String: Any]] = []
    var current = element
    for _ in 0..<v3MaxPath {
        guard let parentObject = attribute(current, kAXParentAttribute) else { return nil }
        // kAXParentAttribute always holds an AXUIElement.
        let parent = parentObject as! AXUIElement
        let siblings = children(parent).filter { appScope == nil || pidInScope(pidOf($0)) }
        path.insert(selectorNode(for: current, among: siblings), at: 0)
        if roleOf(parent) == "AXWindow" {
            var selector: [String: Any] = ["by": "selector", "platform": "ax", "path": path]
            if let app = NSRunningApplication(processIdentifier: pidOf(parent)) {
                selector["app"] = app.bundleIdentifier ?? app.localizedName ?? ""
            }
            if let title = stringAttribute(parent, kAXTitleAttribute), !title.isEmpty, title.count <= 256 {
                selector["window"] = ["title": title]
            }
            return selector
        }
        current = parent
    }
    return nil
}

/// Window metadata (`DeskMatch.window`) for the window owning `element`
/// (P2-17c / BOFF-19528): `{ app, title, processName, className }`.
func matchWindowDict(_ element: AXUIElement) -> [String: Any]? {
    let window = windowOf(element)
    let pid = window.map(pidOf) ?? pidOf(element)
    let app = pid > 0 ? NSRunningApplication(processIdentifier: pid) : nil
    var info: [String: Any] = [:]
    if let app {
        let appName = sanitizeDisplayString(appKey(app), maxLen: 1_024)
        if !appName.isEmpty { info["app"] = appName }
        if let rawProc = app.executableURL?.lastPathComponent ?? app.localizedName {
            let proc = sanitizeDisplayString(rawProc, maxLen: 1_024)
            if !proc.isEmpty { info["processName"] = proc }
        }
    }
    if let window {
        if let rawTitle = stringAttribute(window, kAXTitleAttribute) {
            let title = sanitizeDisplayString(rawTitle, maxLen: 1_024)
            if !title.isEmpty { info["title"] = title }
        }
        if let rawSubrole = stringAttribute(window, kAXSubroleAttribute) {
            let subrole = sanitizeDisplayString(rawSubrole, maxLen: v3MaxSelectorString)
            if !subrole.isEmpty { info["className"] = subrole }
        }
    }
    return info.isEmpty ? nil : info
}

/// The contract's DeskMatch for an element, with a fresh ref.
func matchDict(_ element: AXUIElement, withSelector: Bool = false, withWindow: Bool = false, visibility: VisibilityContext? = nil) -> [String: Any] {
    let rect = frame(of: element)
    var match: [String: Any] = [
        "ref": addRef(element),
        "role": roleOf(element),
        "enabled": boolAttribute(element, kAXEnabledAttribute) ?? true,
        "visible": isVisible(element, rect, visibility),
        "bounds": boundsDict(rect ?? .zero),
    ]
    if let name = nameOf(element) { match["name"] = name }
    if let id = stringAttribute(element, "AXIdentifier"), !id.isEmpty { match["automationId"] = id }
    if let subrole = stringAttribute(element, kAXSubroleAttribute), !subrole.isEmpty { match["className"] = subrole }
    if let value = safeValue(element) as? String { match["value"] = value }
    if withSelector, let selector = selectorFor(element) { match["selector"] = selector }
    if withWindow, let win = matchWindowDict(element) { match["window"] = win }
    return match
}

// MARK: - Windows (contract section 5.1, DeskWindow)

func regularApps(matching name: String?) -> [NSRunningApplication] {
    let wanted = name?.lowercased()
    return NSWorkspace.shared.runningApplications.filter { app in
        // With an app scope only approved apps are seen at all (BOFF-18648).
        guard app.activationPolicy == .regular, !app.isTerminated, appInScope(app) else { return false }
        guard let wanted else { return true }
        return app.bundleIdentifier?.lowercased() == wanted || app.localizedName?.lowercased() == wanted
    }
}

func axApp(_ app: NSRunningApplication) -> AXUIElement {
    let element = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(element, v3AxTimeout)
    return element
}

/// The app's windows, its main window first.
func windowsOf(_ app: NSRunningApplication) -> [AXUIElement] {
    let element = axApp(app)
    var windows = (attribute(element, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    if let mainObject = attribute(element, kAXMainWindowAttribute) {
        // kAXMainWindowAttribute always holds an AXUIElement.
        let main = mainObject as! AXUIElement
        if let index = windows.firstIndex(where: { CFEqual($0, main) }), index > 0 {
            windows.insert(windows.remove(at: index), at: 0)
        }
    }
    return windows
}

/// The usable frame (menu bar and Dock left out) of the screen holding
/// `rect`, in the Accessibility coordinates (origin top left of the main
/// screen). Must run on the main thread.
func visibleFrame(containing rect: CGRect) -> CGRect? {
    let screens = NSScreen.screens
    guard let primary = screens.first else { return nil }
    let height = primary.frame.height
    let flipped = screens.map { screen -> (CGRect, CGRect) in
        let f = screen.frame
        let v = screen.visibleFrame
        return (
            CGRect(x: f.origin.x, y: height - f.origin.y - f.height, width: f.width, height: f.height),
            CGRect(x: v.origin.x, y: height - v.origin.y - v.height, width: v.width, height: v.height)
        )
    }
    let centre = CGPoint(x: rect.midX, y: rect.midY)
    return (flipped.first { $0.0.contains(centre) } ?? flipped.first)?.1
}

func windowStateOf(_ window: AXUIElement) -> String {
    if boolAttribute(window, kAXMinimizedAttribute) == true { return "minimized" }
    if boolAttribute(window, "AXFullScreen") == true { return "maximized" }
    if let rect = frame(of: window), let usable = (try? onMain { visibleFrame(containing: rect) }) ?? nil {
        let close: (CGFloat, CGFloat) -> Bool = { abs($0 - $1) <= 4 }
        if close(rect.minX, usable.minX) && close(rect.minY, usable.minY) && close(rect.width, usable.width) && close(rect.height, usable.height) {
            return "maximized"
        }
    }
    return "normal"
}

func windowDict(_ window: AXUIElement, _ app: NSRunningApplication) -> [String: Any] {
    let focused: Bool = {
        guard app.isActive, let object = attribute(axApp(app), kAXFocusedWindowAttribute) else { return false }
        // kAXFocusedWindowAttribute always holds an AXUIElement.
        return CFEqual(object as! AXUIElement, window)
    }()
    var result: [String: Any] = [
        "app": appKey(app),
        "title": String((stringAttribute(window, kAXTitleAttribute) ?? "").prefix(1_024)),
        "pid": Int(app.processIdentifier),
        "bounds": boundsDict(frame(of: window) ?? .zero),
        "state": windowStateOf(window),
        "focused": focused,
    ]
    if let name = app.localizedName { result["processName"] = name }
    return result
}

func listWindows(_ params: [String: Any]) throws -> [String: Any] {
    try v3Prepare()
    let app = params["app"] as? String
    if let app { try requireAppNameInScope(app) }
    var windows: [[String: Any]] = []
    outer: for running in regularApps(matching: app) {
        for window in windowsOf(running) {
            try checkCancelled()
            windows.append(windowDict(window, running))
            if windows.count >= v3MaxWindows { break outer }
        }
    }
    return ["windows": windows]
}

/// Windows of `app` whose title is `title`, else whose title contains it
/// (as v2's focus_window matches), without case; all of them without one,
/// each app's main window first.
func matchingWindows(_ app: String, _ title: String?) -> [(AXUIElement, NSRunningApplication)] {
    var found: [(AXUIElement, NSRunningApplication)] = []
    for running in regularApps(matching: app) {
        for window in windowsOf(running) {
            if let title, !((stringAttribute(window, kAXTitleAttribute) ?? "").localizedCaseInsensitiveContains(title)) { continue }
            found.append((window, running))
        }
    }
    guard let title else { return found }
    let exact = found.filter { (stringAttribute($0.0, kAXTitleAttribute) ?? "").caseInsensitiveCompare(title) == .orderedSame }
    return exact.isEmpty ? found : exact
}

/// The one window an app-and-title names. Without a title, the app's main
/// window; with one, exactly one match or TARGET_NOT_FOUND with the count.
func oneWindow(_ app: String, _ title: String?) throws -> (AXUIElement, NSRunningApplication) {
    let found = matchingWindows(app, title)
    guard let first = found.first else {
        throw notFound("no window of \(app)\(title.map { " titled '\($0)'" } ?? "")")
    }
    if title != nil && found.count > 1 {
        throw notFound(
            "\(found.count) windows of \(app) match '\(title ?? "")'; give the whole title",
            matches: found.count,
            candidates: found.prefix(v3MaxCandidates).map { matchDict($0.0) }
        )
    }
    return first
}

// MARK: - Selectors (contract section 4)

/// `*` and `?` wildcards, nothing else.
func wildcardMatch(_ pattern: String, _ text: String) -> Bool {
    let p = Array(pattern), t = Array(text)
    var pi = 0, ti = 0, star = -1, mark = 0
    while ti < t.count {
        if pi < p.count && p[pi] == "*" {
            star = pi; mark = ti; pi += 1
        } else if pi < p.count && (p[pi] == "?" || p[pi] == t[ti]) {
            pi += 1; ti += 1
        } else if star >= 0 {
            pi = star + 1; mark += 1; ti = mark
        } else {
            return false
        }
    }
    while pi < p.count && p[pi] == "*" { pi += 1 }
    return pi == p.count
}

/// A path node's conditions against one element, exactly.
func nodeMatches(_ element: AXUIElement, _ node: [String: Any]) -> Bool {
    if let role = node["role"] as? String, role != roleOf(element) { return false }
    if let name = node["name"] as? String, name != nameOf(element) { return false }
    if let id = node["automationId"] as? String, id != stringAttribute(element, "AXIdentifier") { return false }
    if let subrole = node["className"] as? String, subrole != stringAttribute(element, kAXSubroleAttribute) { return false }
    return true
}

func windowMatches(_ window: AXUIElement, _ app: NSRunningApplication, _ conditions: [String: Any]) -> Bool {
    if let title = conditions["title"] as? String {
        let actual = stringAttribute(window, kAXTitleAttribute) ?? ""
        let wildcard = (conditions["titleMatch"] as? String) == "wildcard"
        if wildcard ? !wildcardMatch(title, actual) : title != actual { return false }
    }
    if let subrole = conditions["class"] as? String, subrole != stringAttribute(window, kAXSubroleAttribute) { return false }
    if let process = conditions["processName"] as? String {
        let executable = app.executableURL?.lastPathComponent
        if process != app.localizedName && process != executable { return false }
    }
    return true
}

/// Every element a selector finds, in tree order.
func resolveSelector(_ target: [String: Any]) throws -> [AXUIElement] {
    guard (target["platform"] as? String) == "ax" else {
        throw unsupported("the macOS desk resolves only ax selectors")
    }
    guard let path = target["path"] as? [[String: Any]], !path.isEmpty, path.count <= v3MaxPath else {
        throw notFound("the selector has no path")
    }
    let apps: [NSRunningApplication]
    if let name = target["app"] as? String {
        try requireAppNameInScope(name)
        apps = regularApps(matching: name)
    } else {
        // One read of the app in front: the app checked is the app searched.
        let front = NSWorkspace.shared.frontmostApplication
        if let front { try requirePidInScope(front.processIdentifier) }
        apps = front.map { [$0] } ?? []
    }
    let conditions = (target["window"] as? [String: Any]) ?? [:]
    var current: [AXUIElement] = []
    for app in apps {
        for window in windowsOf(app) where windowMatches(window, app, conditions) {
            current.append(window)
        }
    }
    for node in path {
        try checkCancelled()
        var next: [AXUIElement] = []
        for parent in current {
            // Under an app scope another process's children are never counted,
            // so `index` picks among the approved app's own (BOFF-18648).
            let found = children(parent).filter { (appScope == nil || pidInScope(pidOf($0))) && nodeMatches($0, node) }
            if let index = node["index"] as? Int {
                if index >= 0 && index < found.count { next.append(found[index]) }
            } else {
                next.append(contentsOf: found)
            }
            if next.count >= v3MaxLevelElements { break }
        }
        current = next
        if current.isEmpty { break }
    }
    // Under an app scope an element another process provides (a web view's
    // remote accessibility children) is never returned (BOFF-18648).
    if appScope != nil { current = current.filter { pidInScope(pidOf($0)) } }
    return current
}

// MARK: - Targets

/// The elements a target names: a selector can name several; a ref, point
/// or window names one or none.
func elementsFor(_ target: [String: Any]) throws -> [AXUIElement] {
    switch target["by"] as? String {
    case "selector":
        return try resolveSelector(target)
    case "ref":
        guard let ref = target["ref"] as? String, let element = refs[ref], isAlive(element) else { return [] }
        try requireElementInScope(element)
        return [element]
    case "point":
        guard let x = target["x"] as? Double, let y = target["y"] as? Double else { return [] }
        try requireScopeAt(CGPoint(x: x, y: y))
        var element: AXUIElement?
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, v3AxTimeout)
        guard AXUIElementCopyElementAtPosition(system, Float(x), Float(y), &element) == .success, let element else { return [] }
        try requireElementInScope(element)
        return [element]
    case "window":
        guard let app = target["app"] as? String else { return [] }
        try requireAppNameInScope(app)
        let found = matchingWindows(app, target["title"] as? String)
        // Without a title: the app's main window. With one: every match, so
        // several are refused, never guessed.
        return target["title"] == nil ? Array(found.prefix(1).map { $0.0 }) : found.map { $0.0 }
    default:
        throw unsupported("the macOS desk cannot resolve a \(target["by"] as? String ?? "malformed") target")
    }
}

/// Exactly one element, or TARGET_NOT_FOUND with the count and candidates.
func oneElement(_ target: [String: Any]) throws -> AXUIElement {
    let found = try elementsFor(target)
    // Under an app scope the Apple menu is out of reach (BOFF-18648).
    for element in found { try requireNotAppleMenu(element) }
    if found.count == 1 { return found[0] }
    if found.isEmpty { throw notFound("no element matches the target") }
    throw notFound(
        "\(found.count) elements match the target; make it more exact",
        matches: found.count,
        candidates: found.prefix(v3MaxCandidates).map { matchDict($0) }
    )
}

func targetParam(_ params: [String: Any]) throws -> [String: Any] {
    guard let target = params["target"] as? [String: Any] else { throw notFound("no target") }
    return target
}

// MARK: - find, get (contract section 5)

func find(_ params: [String: Any]) throws -> [String: Any] {
    try v3Prepare()
    let found = try elementsFor(try targetParam(params))
    let limit = min(Swift.max((params["max"] as? Int) ?? 10, 1), v3MaxFind)
    for element in found.prefix(limit) { try requireNotAppleMenu(element) }
    // Refs are valid until the next snapshot or find.
    resetRefs()
    return ["matches": found.prefix(limit).map { matchDict($0, withSelector: true, withWindow: true) }, "truncated": found.count > limit]
}

/// One attribute value as text, or nil when it has no plain text form.
func attributeText(_ element: AXUIElement, _ name: String) -> String? {
    // Not even the length of a secure value.
    if isSecure(element) && [
        "AXValue", "AXSelectedText", "AXValueDescription", "AXNumberOfCharacters",
        "AXSelectedTextRange", "AXSelectedTextRanges", "AXVisibleCharacterRange", "AXInsertionPointLineNumber",
    ].contains(name) { return nil }
    guard let value = attribute(element, name) else { return nil }
    if let text = value as? String { return String(text.prefix(v3MaxValueChars)) }
    if let number = value as? NSNumber {
        if CFGetTypeID(number) == CFBooleanGetTypeID() { return number.boolValue ? "true" : "false" }
        return number.stringValue
    }
    if CFGetTypeID(value) == AXValueGetTypeID() {
        // Checked by the type id just above.
        let axValue = value as! AXValue
        switch AXValueGetType(axValue) {
        case .cgPoint:
            var point = CGPoint.zero
            AXValueGetValue(axValue, .cgPoint, &point)
            return "\(Int(point.x)),\(Int(point.y))"
        case .cgSize:
            var size = CGSize.zero
            AXValueGetValue(axValue, .cgSize, &size)
            return "\(Int(size.width))x\(Int(size.height))"
        case .cgRect:
            var rect = CGRect.zero
            AXValueGetValue(axValue, .cgRect, &rect)
            return "\(Int(rect.origin.x)),\(Int(rect.origin.y)) \(Int(rect.width))x\(Int(rect.height))"
        case .cfRange:
            var range = CFRange()
            AXValueGetValue(axValue, .cfRange, &range)
            return "\(range.location):\(range.length)"
        default:
            return nil
        }
    }
    if CFGetTypeID(value) == AXUIElementGetTypeID() {
        // Checked by the type id just above.
        return roleOf(value as! AXUIElement)
    }
    if let list = value as? [Any] { return "\(list.count) items" }
    return nil
}

let defaultAttributes = [
    "AXRole", "AXSubrole", "AXRoleDescription", "AXIdentifier", "AXTitle", "AXDescription", "AXHelp",
    "AXEnabled", "AXFocused", "AXSelected", "AXExpanded", "AXPlaceholderValue",
]

/// AX attribute names only: `AX` and letters, nothing that could be a path.
func attributeNames(_ requested: Any?) -> [String] {
    guard let names = requested as? [String], !names.isEmpty else { return defaultAttributes }
    return names.prefix(v3MaxAttributes).filter { name in
        name.count <= 64 && name.hasPrefix("AX") && name.allSatisfy { $0.isASCII && $0.isLetter }
    }
}

func attributesDict(_ element: AXUIElement, _ names: [String]) -> [String: String] {
    var result: [String: String] = [:]
    for name in names {
        if let text = attributeText(element, name) { result[name] = text }
    }
    return result
}

func stateDict(_ element: AXUIElement) -> [String: String] {
    let bool: (Bool) -> String = { $0 ? "true" : "false" }
    var state: [String: String] = [
        "enabled": bool(boolAttribute(element, kAXEnabledAttribute) ?? true),
        "visible": bool(isVisible(element, frame(of: element))),
        "focused": bool(boolAttribute(element, kAXFocusedAttribute) ?? false),
    ]
    let role = roleOf(element)
    if ["AXCheckBox", "AXRadioButton", "AXSwitch", "AXToggle"].contains(role) || stringAttribute(element, kAXSubroleAttribute) == "AXSwitch" {
        state["checked"] = bool(((attribute(element, kAXValueAttribute) as? NSNumber)?.intValue ?? 0) != 0)
    }
    if let expanded = boolAttribute(element, kAXExpandedAttribute) ?? boolAttribute(element, "AXDisclosing") {
        state["expanded"] = bool(expanded)
    }
    if let selected = boolAttribute(element, kAXSelectedAttribute) { state["selected"] = bool(selected) }
    var settable: DarwinBoolean = false
    if AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success {
        state["editable"] = bool(settable.boolValue && !isSecure(element))
    }
    return state
}

func get(_ params: [String: Any]) throws -> [String: Any] {
    try v3Prepare()
    let element = try oneElement(try targetParam(params))
    let isWindow = roleOf(element) == "AXWindow"
    let value: Any
    switch params["what"] as? String {
    case "name":
        value = nameOf(element) ?? NSNull()
    case "text":
        if isSecure(element) { value = NSNull() }
        else if isWindow { value = stringAttribute(element, kAXTitleAttribute) ?? NSNull() }
        else if let text = safeValue(element) as? String { value = text }
        else { value = nameOf(element) ?? NSNull() }
    case "value":
        value = safeValue(element) ?? NSNull()
    case "state":
        value = isWindow ? windowStateOf(element) : stateDict(element)
    case "bounds":
        guard let rect = frame(of: element) else { throw notFound("the element has no position on the screen") }
        value = boundsDict(rect)
    case "attributes":
        value = attributesDict(element, attributeNames(params["attributes"]))
    default:
        throw unsupported("get cannot read '\(params["what"] as? String ?? "")'")
    }
    return ["value": value]
}

// MARK: - invoke, set_value, toggle, select, expand

func actionNames(_ element: AXUIElement) -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(element, &names) == .success, let list = names as? [String] else { return [] }
    return list
}

func perform(_ element: AXUIElement, _ action: String) throws {
    guard actionNames(element).contains(action) else {
        throw unsupported("the \(roleOf(element)) element does not support \(action)")
    }
    // A request cancelled while its target was looked up sends no UI mutation
    // (BOFF-18393): every press, confirm and pick goes through here.
    try checkCancelled()
    let status = AXUIElementPerformAction(element, action as CFString)
    guard status == .success else {
        throw HelperError(code: "HELPER_FAILED", message: "\(action) failed (\(status.rawValue))")
    }
}

func setAttribute(_ element: AXUIElement, _ name: String, _ value: CFTypeRef) throws {
    var settable: DarwinBoolean = false
    guard AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success, settable.boolValue else {
        throw unsupported("the \(roleOf(element)) element's \(name) cannot be set")
    }
    // As for perform: no attribute is set for a cancelled request (BOFF-18393).
    try checkCancelled()
    let status = AXUIElementSetAttributeValue(element, name as CFString, value)
    guard status == .success else {
        throw HelperError(code: "HELPER_FAILED", message: "setting \(name) failed (\(status.rawValue))")
    }
}

func invoke(_ params: [String: Any]) throws -> Any? {
    try v3Prepare()
    try perform(try oneElement(try targetParam(params)), kAXPressAction)
    return nil
}

func setValue(_ params: [String: Any]) throws -> Any? {
    try v3Prepare()
    let element = try oneElement(try targetParam(params))
    if isSecure(element) {
        throw unsupported("a secure text field is filled only by secret_fill")
    }
    try setAttribute(element, kAXValueAttribute, ((params["value"] as? String) ?? "") as CFString)
    return nil
}

func checkedState(_ element: AXUIElement) -> Bool? {
    guard let number = attribute(element, kAXValueAttribute) as? NSNumber else { return nil }
    return number.intValue != 0
}

func toggle(_ params: [String: Any]) throws -> [String: Any] {
    try v3Prepare()
    let element = try oneElement(try targetParam(params))
    guard let before = checkedState(element) else {
        throw unsupported("the \(roleOf(element)) element has no on or off state")
    }
    let wanted = params["state"] as? String
    if wanted == nil || (wanted == "on") != before {
        try perform(element, kAXPressAction)
        // The new state shows after the app handles the press.
        for _ in 0..<10 {
            if checkedState(element) != before { break }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }
    return ["value": (checkedState(element) ?? !before) ? "on" : "off"]
}

/// The item named `item` inside a list, table, outline, menu or a pop-up's menu.
func namedItem(_ container: AXUIElement, _ item: String, depth: Int = 0) -> AXUIElement? {
    if depth > 4 { return nil }
    for child in children(container) {
        if nameOf(child) == item { return child }
        // A row names itself through its cells' text.
        if ["AXRow", "AXOutlineRow"].contains(roleOf(child)) || stringAttribute(child, kAXSubroleAttribute) == "AXOutlineRow" {
            if children(child).contains(where: { nameOf($0) == item || children($0).contains { nameOf($0) == item } }) { return child }
        }
        if ["AXMenu", "AXScrollArea", "AXGroup"].contains(roleOf(child)), let found = namedItem(child, item, depth: depth + 1) {
            return found
        }
    }
    return nil
}

func select(_ params: [String: Any]) throws -> Any? {
    try v3Prepare()
    let element = try oneElement(try targetParam(params))
    guard let item = params["item"] as? String else {
        // No item: select the target itself (a row, a tab, a radio button).
        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(element, kAXSelectedAttribute as CFString, &settable) == .success, settable.boolValue {
            try setAttribute(element, kAXSelectedAttribute, kCFBooleanTrue)
        } else {
            try perform(element, kAXPressAction)
        }
        return nil
    }
    switch roleOf(element) {
    case "AXComboBox":
        try setAttribute(element, kAXValueAttribute, item as CFString)
        try? perform(element, kAXConfirmAction)
    case "AXPopUpButton", "AXMenuButton":
        try perform(element, kAXPressAction)
        var menuItem: AXUIElement?
        for _ in 0..<20 {
            menuItem = namedItem(element, item)
            if menuItem != nil { break }
            Thread.sleep(forTimeInterval: 0.05)
        }
        // Close the menu that was opened, so nothing is left on the screen.
        let closeMenu = {
            if let menu = children(element).first(where: { roleOf($0) == "AXMenu" }) { _ = AXUIElementPerformAction(menu, kAXCancelAction as CFString) }
        }
        guard let menuItem else {
            closeMenu()
            throw notFound("no item '\(item)' in the menu")
        }
        // The item that gets the press must itself be in scope (BOFF-18648).
        do {
            try requireElementInScope(menuItem)
            try requireNotAppleMenu(menuItem)
            // Cancelled at the last moment (BOFF-18393): the press throws, and the menu is closed.
            try perform(menuItem, kAXPressAction)
        } catch {
            closeMenu()
            throw error
        }
    default:
        guard let row = namedItem(element, item) else { throw notFound("no item '\(item)' in the \(roleOf(element))") }
        try requireElementInScope(row)
        try requireNotAppleMenu(row)
        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(row, kAXSelectedAttribute as CFString, &settable) == .success, settable.boolValue {
            try setAttribute(row, kAXSelectedAttribute, kCFBooleanTrue)
        } else {
            try perform(row, kAXPressAction)
        }
    }
    return nil
}

func expand(_ params: [String: Any]) throws -> Any? {
    try v3Prepare()
    let element = try oneElement(try targetParam(params))
    let open = (params["state"] as? String ?? "expanded") == "expanded"
    for name in ["AXDisclosing", kAXExpandedAttribute] {
        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success, settable.boolValue {
            if boolAttribute(element, name) != open { try setAttribute(element, name, open ? kCFBooleanTrue : kCFBooleanFalse) }
            return nil
        }
    }
    // A disclosure triangle (or a pop-up) opens and closes by pressing.
    if let current = boolAttribute(element, kAXExpandedAttribute) ?? checkedState(element) {
        if current != open { try perform(element, kAXPressAction) }
        return nil
    }
    throw unsupported("the \(roleOf(element)) element does not expand or collapse")
}

// MARK: - open_app, close_app, window_state

let applicationFolders = ["/Applications", "/System/Applications", "/System/Applications/Utilities", "/Applications/Utilities"]

/// The registered app `name` names: a bundle id LaunchServices knows, or an
/// app of that name in the standard Applications folders. Never a path.
func applicationURL(_ name: String) throws -> URL {
    let refused = notFound("'\(name)' is not an application registered on this Mac; give its bundle id (com.apple.TextEdit) or its name (TextEdit)")
    guard !name.isEmpty, name.count <= 255, !name.contains("/"), !name.contains(":"),
          !name.hasPrefix("."), !name.hasPrefix("~"), !name.hasPrefix("-") else { throw refused }
    let bundleIdShape = name.range(of: "^[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)+$", options: .regularExpression) != nil
    if bundleIdShape, let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: name) {
        return url
    }
    var folders = applicationFolders
    // With an app scope the person's own ~/Applications is not searched:
    // an approved app could have saved a bundle there (BOFF-18648).
    if appScope == nil {
        folders.append(FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications").path)
    }
    let wanted = "\(name.lowercased()).app"
    for folder in folders {
        guard let entries = try? FileManager.default.contentsOfDirectory(atPath: folder) else { continue }
        if let entry = entries.first(where: { $0.lowercased() == wanted }) {
            return URL(fileURLWithPath: folder).appendingPathComponent(entry)
        }
    }
    throw refused
}

/// `open_app` arguments: documents only (existing files by absolute path, or
/// http and https URLs).
func documentURLs(_ args: [String]) throws -> [URL] {
    try args.map { arg in
        if arg.hasPrefix("/") {
            let url = URL(fileURLWithPath: arg).standardizedFileURL
            var isDirectory: ObjCBool = false
            guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory), !isDirectory.boolValue else {
                throw notFound("no file at \(arg)")
            }
            let resolved = url.resolvingSymlinksInPath()
            let executable = FileManager.default.isExecutableFile(atPath: resolved.path)
            if executable || v3RefusedDocumentExtensions.contains(resolved.pathExtension.lowercased()) {
                throw unsupported("open_app does not hand over scripts or executables (\(resolved.lastPathComponent))")
            }
            return url
        }
        if let url = URL(string: arg), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https", url.host != nil {
            return url
        }
        throw unsupported("an open_app argument must be an absolute file path or an http or https URL")
    }
}

/// What NSWorkspace's completion handler reported, read after it signalled.
final class OpenOutcome: @unchecked Sendable {
    private let lock = NSLock()
    private var app: NSRunningApplication?
    private var error: Error?

    func set(_ app: NSRunningApplication?, _ error: Error?) {
        lock.lock()
        self.app = app
        self.error = error
        lock.unlock()
    }

    func get() -> (NSRunningApplication?, Error?) {
        lock.lock()
        defer { lock.unlock() }
        return (app, error)
    }
}

func openApp(_ params: [String: Any]) throws -> [String: Any] {
    try v3Prepare()
    let name = (params["app"] as? String) ?? ""
    // With an app scope the name asked for must itself be approved, before
    // any lookup, so the answer never tells which other apps are installed.
    try requireAppNameInScope(name)
    let url = try applicationURL(name)
    guard let bundle = Bundle(url: url), let bundleId = bundle.bundleIdentifier else {
        throw notFound("'\(name)' is not an application registered on this Mac")
    }
    try requireScopedApplication(url, bundle)
    if v3RefusedApps.contains(bundleId.lowercased()) {
        throw unsupported("\(bundleId) runs commands; shell steps use the shell action and its own setting")
    }
    let documents = try documentURLs((params["args"] as? [String]) ?? [])
    let waitForTitle = params["waitForTitle"] as? String
    let wasRunning = !regularApps(matching: bundleId).isEmpty
    let before = regularApps(matching: bundleId).flatMap { windowsOf($0) }

    let config = NSWorkspace.OpenConfiguration()
    config.activates = true
    config.promptsUserIfNeeded = false
    // Under an app scope Launch Services must start the installation that
    // was checked, not hand documents to another running copy (BOFF-18648).
    if appScope != nil { config.allowsRunningApplicationSubstitution = false }
    let done = DispatchSemaphore(value: 0)
    let outcome = OpenOutcome()
    let completion: @Sendable (NSRunningApplication?, Error?) -> Void = { app, error in
        outcome.set(app, error)
        done.signal()
    }
    if documents.isEmpty {
        NSWorkspace.shared.openApplication(at: url, configuration: config, completionHandler: completion)
    } else {
        NSWorkspace.shared.open(documents, withApplicationAt: url, configuration: config, completionHandler: completion)
    }
    while done.wait(timeout: .now() + 0.2) == .timedOut { try checkCancelled() }
    let (opened, failure) = outcome.get()
    if let failure { throw HelperError(code: "HELPER_FAILED", message: "macOS did not open \(bundleId): \(failure.localizedDescription)") }
    guard let app = opened ?? regularApps(matching: bundleId).first else {
        throw HelperError(code: "HELPER_FAILED", message: "macOS did not open \(bundleId)")
    }
    markHelperActivation(pid: app.processIdentifier)

    // An app that was running and is only brought to the front shows no new
    // window: wait a little for one, not the full time.
    let wait = waitForTitle != nil ? v3OpenWaitTitleSeconds : (wasRunning && documents.isEmpty ? v3OpenWaitRunningSeconds : v3OpenWaitSeconds)
    let deadline = Date().addingTimeInterval(wait)
    while Date() < deadline {
        try checkCancelled()
        let windows = windowsOf(app)
        let fresh: [AXUIElement]
        if let waitForTitle {
            fresh = windows.filter { (stringAttribute($0, kAXTitleAttribute) ?? "").localizedCaseInsensitiveContains(waitForTitle) }
        } else {
            fresh = windows.filter { window in !before.contains { CFEqual($0, window) } }
        }
        if !fresh.isEmpty { return ["windows": fresh.map { windowDict($0, app) }] }
        Thread.sleep(forTimeInterval: 0.2)
    }
    if let waitForTitle {
        throw HelperError(code: "TIMEOUT", message: "no window of \(bundleId) titled '\(waitForTitle)' showed")
    }
    // An app that was already running may show no new window: answer its windows.
    return ["windows": windowsOf(app).map { windowDict($0, app) }]
}

func closeApp(_ params: [String: Any]) throws -> Any? {
    try v3Prepare()
    let name = (params["app"] as? String) ?? ""
    try requireAppNameInScope(name)
    let apps = regularApps(matching: name)
    if apps.isEmpty { throw notFound("\(name) is not running") }
    if apps.contains(where: { $0.bundleIdentifier?.lowercased() == "com.vibecontrols.desk-helper" }) {
        throw unsupported("the desk helper is not closed by an action")
    }
    if let title = params["title"] as? String {
        let windows = matchingWindows(name, title)
        if windows.isEmpty { throw notFound("no window of \(name) titled '\(title)'") }
        // Check every window first: a half-done close is worse than none.
        let buttons: [AXUIElement] = try windows.map { pair in
            guard let object = attribute(pair.0, kAXCloseButtonAttribute) else {
                throw unsupported("a window of \(name) titled '\(title)' has no close button")
            }
            // kAXCloseButtonAttribute always holds an AXUIElement.
            return object as! AXUIElement
        }
        for button in buttons { try perform(button, kAXPressAction) }
        return nil
    }
    // A polite quit: the app may ask to save first. Never a forced kill.
    let accepted = apps.map { $0.terminate() }
    if !accepted.contains(true) { throw unsupported("\(name) did not accept a polite quit") }
    return nil
}

/// Frames of windows a `maximized` set, to put back on `normal`.
var restoreFrames: [UInt: CGRect] = [:]

func setFrame(_ window: AXUIElement, _ rect: CGRect) throws {
    var origin = rect.origin
    var size = rect.size
    guard let position = AXValueCreate(.cgPoint, &origin), let dimensions = AXValueCreate(.cgSize, &size) else {
        throw HelperError(code: "HELPER_FAILED", message: "could not build the window frame")
    }
    try setAttribute(window, kAXPositionAttribute, position)
    try setAttribute(window, kAXSizeAttribute, dimensions)
}

func windowState(_ params: [String: Any]) throws -> [String: Any] {
    try v3Prepare()
    let name = (params["app"] as? String) ?? ""
    try requireAppNameInScope(name)
    let wanted = (params["state"] as? String) ?? "normal"
    let title = params["title"] as? String
    let (window, app) = try oneWindow(name, title)
    let key = CFHash(window)
    switch wanted {
    case "minimized":
        try setAttribute(window, kAXMinimizedAttribute, kCFBooleanTrue)
    case "maximized":
        if boolAttribute(window, kAXMinimizedAttribute) == true { try setAttribute(window, kAXMinimizedAttribute, kCFBooleanFalse) }
        guard let rect = frame(of: window), let usable = try onMain({ visibleFrame(containing: rect) }) else {
            throw HelperError(code: "HELPER_FAILED", message: "no screen for the window")
        }
        if windowStateOf(window) != "maximized" { restoreFrames[key] = rect }
        try setFrame(window, usable)
    case "normal":
        if boolAttribute(window, kAXMinimizedAttribute) == true { try setAttribute(window, kAXMinimizedAttribute, kCFBooleanFalse) }
        if boolAttribute(window, "AXFullScreen") == true { try setAttribute(window, "AXFullScreen", kCFBooleanFalse) }
        // The saved frame is forgotten only once the restore succeeded, so a cancelled
        // restore can be asked again (BOFF-18393).
        if let rect = restoreFrames[key] {
            try setFrame(window, rect)
            restoreFrames.removeValue(forKey: key)
        }
    default:
        throw unsupported("unknown window state '\(wanted)'")
    }
    // macOS animates minimise and restore: wait up to a second for the state.
    for _ in 0..<20 {
        if windowStateOf(window) == wanted { break }
        Thread.sleep(forTimeInterval: 0.05)
    }
    return ["windows": [windowDict(window, app)]]
}

// MARK: - highlight

var highlightWindows: [NSWindow] = []

func drawOutline(_ rect: CGRect, durationMs: Int) {
    guard let primary = NSScreen.screens.first else { return }
    let pad: CGFloat = 3
    let flipped = CGRect(
        x: rect.minX - pad,
        y: primary.frame.height - rect.maxY - pad,
        width: rect.width + 2 * pad,
        height: rect.height + 2 * pad
    )
    let window = NSWindow(contentRect: flipped, styleMask: .borderless, backing: .buffered, defer: false)
    window.isOpaque = false
    window.backgroundColor = .clear
    window.level = .screenSaver
    window.ignoresMouseEvents = true
    window.hasShadow = false
    window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle]
    let view = NSView(frame: NSRect(origin: .zero, size: flipped.size))
    view.wantsLayer = true
    view.layer?.borderColor = NSColor.systemRed.cgColor
    view.layer?.borderWidth = 3
    window.contentView = view
    window.orderFrontRegardless()
    highlightWindows.append(window)
    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(durationMs)) {
        window.orderOut(nil)
        highlightWindows.removeAll { $0 === window }
    }
}

func highlight(_ params: [String: Any]) throws -> [String: Any] {
    try v3Prepare()
    let element = try oneElement(try targetParam(params))
    guard let rect = frame(of: element), rect.width > 0, rect.height > 0 else {
        throw notFound("the element has no position on the screen")
    }
    let duration = min(max((params["durationMs"] as? Int) ?? 1_000, 1), v3MaxHighlightMs)
    try onMain { drawOutline(rect, durationMs: duration) }
    return ["matches": [matchDict(element)]]
}

// MARK: - snapshot with options (desk-tree-v1)

func treeSnapshot(_ params: [String: Any]) throws -> [String: Any] {
    try v3Prepare()
    let maxNodes = min(max((params["maxNodes"] as? Int) ?? v3DefaultTreeNodes, 1), v3MaxTreeNodes)
    let maxDepth = min(max((params["depth"] as? Int) ?? v3MaxTreeDepth, 1), v3MaxTreeDepth)
    let names = params["attributes"] == nil ? [] : attributeNames(params["attributes"])
    let scope = (params["scope"] as? [String: Any]) ?? [:]

    var root: AXUIElement
    var window: (AXUIElement, NSRunningApplication)?
    if let target = scope["target"] as? [String: Any] {
        root = try oneElement(target)
        if let owner = windowOf(root), let app = NSRunningApplication(processIdentifier: pidOf(owner)) { window = (owner, app) }
    } else if let app = scope["app"] as? String {
        try requireAppNameInScope(app)
        let found = try oneWindow(app, scope["title"] as? String)
        root = found.0
        window = found
    } else {
        guard let front = NSWorkspace.shared.frontmostApplication else { throw notFound("no app is in front") }
        try requirePidInScope(front.processIdentifier)
        if let title = scope["title"] as? String {
            let found = try oneWindow(appKey(front), title)
            root = found.0
            window = found
        } else if let first = windowsOf(front).first {
            root = first
            window = (first, front)
        } else {
            root = axApp(front)
        }
    }

    // A tree is a snapshot: earlier refs end here.
    resetRefs()
    let visibility = VisibilityContext(
        minimized: window.map { boolAttribute($0.0, kAXMinimizedAttribute) == true },
        displays: displaysUnion()
    )
    var nodes: [[String: Any]] = []
    var truncated = false
    // With an app scope (BOFF-18648) an element of another process, or one
    // that another app's window covers, is left out with its text and ref;
    // its children hang off the nearest element that is kept.
    let layers = appScope != nil ? screenWindows() : nil
    var visited = 0
    // Depth-first, children in order, so a parent always comes before its children.
    var stack: [(AXUIElement, Int, String?)] = [(root, 0, nil)]
    while let item = stack.popLast() {
        let (element, depth, parent) = item
        try checkCancelled()
        if nodes.count >= maxNodes || visited >= maxNodes * 4 { truncated = true; break }
        visited += 1
        if let layers, !shownInScope(frame(of: element), pidOf(element), layers) {
            let hiddenKids = scopedChildren(element, children(element))
            if depth < maxDepth {
                for child in hiddenKids.reversed() { stack.append((child, depth + 1, parent)) }
            } else if !hiddenKids.isEmpty {
                truncated = true
            }
            continue
        }
        var node = matchDict(element, visibility: visibility)
        node["depth"] = depth
        if let parent { node["parentRef"] = parent }
        if !names.isEmpty { node["attributes"] = attributesDict(element, names) }
        nodes.append(node)
        let kids = scopedChildren(element, children(element))
        if depth >= maxDepth {
            if !kids.isEmpty { truncated = true }
            continue
        }
        // Reversed, so the first child is visited first.
        let ref = node["ref"] as? String
        for child in kids.reversed() { stack.append((child, depth + 1, ref)) }
    }
    var result: [String: Any] = ["format": "desk-tree-v1", "nodes": nodes, "truncated": truncated]
    // Under an app scope a window that another app covers is not described.
    if let window, layers == nil || shownInScope(frame(of: window.0), pidOf(window.0), layers ?? []) {
        result["window"] = windowDict(window.0, window.1)
    }
    return result
}

// MARK: - Dispatch

/// The v3 methods; nil when `method` is not one of them.
func handleV3(_ method: String, _ params: [String: Any]) throws -> Any?? {
    switch method {
    case "session": return session()
    case "find": return try find(params)
    case "get": return try get(params)
    case "invoke": return try invoke(params)
    case "setValue": return try setValue(params)
    case "toggle": return try toggle(params)
    case "select": return try select(params)
    case "expand": return try expand(params)
    case "listWindows": return try listWindows(params)
    case "openApp": return try openApp(params)
    case "closeApp": return try closeApp(params)
    case "windowState": return try windowState(params)
    case "highlight": return try highlight(params)
    case "treeSnapshot": return try treeSnapshot(params)
    default: return nil
    }
}
