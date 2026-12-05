// The desk meta's app scope in the macOS desk helper (BOFF-18648; the meta's
// `enforcesAppScope`, BOFF-18156).
//
// On a person's own Mac the desk meta passes the apps the person approved for
// a Steward with every screen request, as "appScope": {"apps": [...]}
// (trimmed, lower-cased). An app is in scope when its name (localizedName,
// "TextEdit") or its bundle id ("com.apple.TextEdit"), lower-cased, is in the
// list. With a scope:
//
//   - a point target must land in a window of an approved app (the window on
//     top at that point, from the window server's list), a ref or selector
//     element must belong to an approved app's process, and an app named in a
//     request (a window target, a selector's app, focus_window, list_windows,
//     close_app, window_state, open_app) must itself be approved, before any
//     window is looked up or raised;
//   - typing and key presses go only to an approved app in front, which must
//     not change while they run;
//   - snapshots leave out an approved app's elements that another app's
//     window covers, and only approved apps' elements are read at all;
//   - screenshots are composed from approved apps' windows only, on black.
//
// Every refusal is LOCAL_CONSENT_OFF "app '<name>' is not on the allow list"
// ("none" when no app's window is there), so the meta audits it. Without a
// scope (a cloud or unscoped desk) none of this applies.

import AppKit
import ApplicationServices
import Foundation
import Security

/// The approved apps of the request being handled, lower-cased; nil without a scope.
/// Requests run one at a time on the helper's work queue, so one value is enough.
var appScope: Set<String>? = nil

let maxScopeApps = 64
let maxScopeApp = 256
/// UTF-16 units typed between two checks of the app in front, under a scope.
let scopedTypeChunk = 16
/// How long a targeted type waits for the focus to reach the clicked app.
let scopeFocusWait: TimeInterval = 0.5

func scopeMalformed() -> HelperError {
    HelperError(code: "LOCAL_CONSENT_OFF", message: "the app scope is malformed, so the app allow list cannot be held")
}

/// The request's "appScope" as a set of lower-cased names. Absent: nil.
/// Present but malformed: the request is refused, never run unscoped.
func parseScope(_ params: [String: Any]) throws -> Set<String>? {
    guard params.keys.contains("appScope") else { return nil }
    guard let scope = params["appScope"] as? [String: Any], let apps = scope["apps"] as? [Any], apps.count <= maxScopeApps else {
        throw scopeMalformed()
    }
    var names = Set<String>()
    for item in apps {
        guard let name = item as? String, name.utf16.count <= maxScopeApp else { throw scopeMalformed() }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !trimmed.isEmpty { names.insert(trimmed) }
    }
    return names
}

/// The refusal the desk meta audits (vibe-plugin-desk `notOnAllowList`).
func notOnAllowList(_ app: String) -> HelperError {
    let name = app.replacingOccurrences(of: "\n", with: " ").replacingOccurrences(of: "\r", with: " ")
    return HelperError(code: "LOCAL_CONSENT_OFF", message: "app '\(name.isEmpty ? "none" : String(name.prefix(maxScopeApp)))' is not on the allow list")
}

let helperPid = ProcessInfo.processInfo.processIdentifier

func appInScope(_ app: NSRunningApplication?) -> Bool {
    guard let scope = appScope else { return true }
    guard let app, app.processIdentifier != helperPid else { return false }
    let names = [app.localizedName, app.bundleIdentifier].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
    return names.contains { !$0.isEmpty && scope.contains($0) }
}

func pidInScope(_ pid: pid_t) -> Bool {
    guard appScope != nil else { return true }
    guard pid > 0 else { return false }
    return appInScope(NSRunningApplication(processIdentifier: pid))
}

/// The name a refusal shows for the app of a process.
func scopeLabel(_ pid: pid_t) -> String {
    guard pid > 0, pid != helperPid else { return "none" }
    guard let app = NSRunningApplication(processIdentifier: pid) else { return "unknown" }
    return app.localizedName ?? app.bundleIdentifier ?? "unknown"
}

func requirePidInScope(_ pid: pid_t) throws {
    if !pidInScope(pid) { throw notOnAllowList(scopeLabel(pid)) }
}

/// With a scope, refuse an element that another app's process provides.
func requireElementInScope(_ element: AXUIElement) throws {
    guard appScope != nil else { return }
    try requirePidInScope(pidOf(element))
}

/// With a scope, refuse an app named in a request before any window is looked up.
func requireAppNameInScope(_ name: String?) throws {
    guard let scope = appScope else { return }
    let wanted = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let bare = wanted.hasSuffix(".app") ? String(wanted.dropLast(4)) : wanted
    if bare.isEmpty { throw notOnAllowList(name ?? "") }
    if scope.contains(wanted) || scope.contains(bare) { return }
    // A running app approved by its name may be asked for by its bundle id
    // and the other way round (a selector `find` returns the bundle id).
    let running = NSWorkspace.shared.runningApplications.filter { app in
        app.bundleIdentifier?.lowercased() == wanted || app.localizedName?.lowercased() == wanted
    }
    if !running.contains(where: { appInScope($0) }) { throw notOnAllowList(name ?? "") }
}

/// A window on screen as the window server lists it: its owner and frame, in
/// the coordinates of point targets and Accessibility frames (origin at the
/// top left of the main display).
struct ScreenWindow {
    let pid: pid_t
    let bounds: CGRect
}

/// The windows on screen, front to back, the helper's own left out. A window
/// that draws nothing (alpha 0) is left out too: it hides nothing.
func screenWindows() -> [ScreenWindow] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var windows: [ScreenWindow] = []
    for info in list {
        guard let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid != helperPid else { continue }
        if let alpha = (info[kCGWindowAlpha as String] as? NSNumber)?.doubleValue, alpha <= 0 { continue }
        guard let raw = info[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: raw), bounds.width > 0, bounds.height > 0 else { continue }
        windows.append(ScreenWindow(pid: pid, bounds: bounds))
    }
    return windows
}

/// The process whose window is on top at a point, 0 when only the desktop is there.
func ownerAt(_ point: CGPoint, _ windows: [ScreenWindow]) -> pid_t {
    windows.first { $0.bounds.contains(point) }?.pid ?? 0
}

/// Whether the element lies in the Apple menu (the first item of an app's
/// menu bar), whose items open System Settings, the App Store and Force
/// Quit, or log out: under an app scope it is left out and refused, like the
/// system shortcuts (BOFF-18641).
func inAppleMenu(_ element: AXUIElement) -> Bool {
    var current: AXUIElement? = element
    for _ in 0..<24 {
        guard let node = current else { return false }
        guard let parentObject = attribute(node, kAXParentAttribute) else { return false }
        // kAXParentAttribute always holds an AXUIElement.
        let parent = parentObject as! AXUIElement
        if roleOf(node) == "AXMenuBarItem" && roleOf(parent) == "AXMenuBar" {
            return children(parent).first.map { CFEqual($0, node) } ?? false
        }
        current = parent
    }
    return false
}

/// With a scope, refuse an element in the Apple menu.
func requireNotAppleMenu(_ element: AXUIElement) throws {
    if appScope != nil && inAppleMenu(element) {
        throw HelperError(code: "LOCAL_CONSENT_OFF", message: "the Apple menu opens system apps and settings; a Steward may not use it")
    }
}

/// The children a scoped walk visits: an app's menu bar without the Apple menu.
func scopedChildren(_ element: AXUIElement, _ kids: [AXUIElement]) -> [AXUIElement] {
    guard appScope != nil, roleOf(element) == "AXMenuBar" else { return kids }
    return Array(kids.dropFirst())
}

/// The process of the window a mouse-down at `point` would hit (AppKit's own
/// hit test, which skips windows that ignore the mouse), 0 when none.
func hitOwner(_ point: CGPoint) -> pid_t {
    let number: Int = (try? onMain { () -> Int in
        guard let primary = NSScreen.screens.first else { return 0 }
        let flipped = NSPoint(x: point.x, y: primary.frame.height - point.y)
        return NSWindow.windowNumber(at: flipped, belowWindowWithWindowNumber: 0)
    }) ?? 0
    guard number > 0,
          let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(number)) as? [[String: Any]],
          let pid = (list.first?[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value else { return 0 }
    return pid
}

/// With a scope, refuse unless the window that receives input at the point
/// (by the hit test, and the window drawn on top there) belongs to an
/// approved app.
func requireScopeAt(_ point: CGPoint) throws {
    guard appScope != nil else { return }
    let hit = hitOwner(point)
    if !pidInScope(hit) { throw notOnAllowList(scopeLabel(hit)) }
    let top = ownerAt(point, screenWindows())
    if !pidInScope(top) { throw notOnAllowList(scopeLabel(top)) }
}

/// Whether an element of process `pid` at `rect` may show under the scope:
/// its process is approved and its centre lies in a window of that same
/// process that is on top there. An element with no place on screen cannot
/// be covered and shows when its process is approved.
func shownInScope(_ rect: CGRect?, _ pid: pid_t, _ windows: [ScreenWindow]) -> Bool {
    guard appScope != nil else { return true }
    guard pidInScope(pid) else { return false }
    guard let rect, rect.width > 0, rect.height > 0 else { return true }
    return ownerAt(CGPoint(x: rect.midX, y: rect.midY), windows) == pid
}

func frontPid() -> pid_t {
    NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
}

/// With a scope, the approved app in front that the following keystrokes may
/// go to, waiting up to `wait` seconds for the focus to reach one. 0 without a scope.
/// When `wanted` is not 0 only that process counts as arrived: a targeted
/// type never starts in the approved app that was in front before the
/// target's app came forward.
func requireFrontInScope(wait: TimeInterval, wanted: pid_t = 0) throws -> pid_t {
    guard appScope != nil else { return 0 }
    let deadline = Date().addingTimeInterval(wait)
    while true {
        let pid = frontPid()
        if pidInScope(pid) && (wanted == 0 || pid == wanted) { return pid }
        if Date() >= deadline {
            if pidInScope(pid) { throw frontChanged("the target's app did not come to the front; nothing was typed") }
            throw notOnAllowList(scopeLabel(pid))
        }
        Thread.sleep(forTimeInterval: 0.025)
    }
}

/// With a scope, refuse once the app in front is not the one the keystrokes started in.
func requireSameFront(_ pid: pid_t) throws {
    guard appScope != nil else { return }
    let now = frontPid()
    if !pidInScope(now) { throw notOnAllowList(scopeLabel(now)) }
    if now != pid { throw frontChanged("the app in front changed; nothing more was sent") }
}

/// The input stopped because the app in front changed to another approved
/// app: not an allow-list refusal, so the meta does not audit it as one.
func frontChanged(_ message: String) -> HelperError {
    HelperError(code: "LOCAL_CONSENT_OFF", message: message)
}

/// The folders an app may be started from under a scope: only an
/// administrator installs there, so an approved app that can save files
/// cannot plant an app bundle for a Steward to start.
let scopedApplicationFolders = [
    "/Applications", "/System/Applications", "/System/Library/CoreServices",
    // Safari and its helpers live in Apple's read-only app cryptex (SIP).
    "/System/Volumes/Preboot/Cryptexes/App/System/Applications",
]

/// Under a scope: `open_app` starts only an approved app (by its bundle id or
/// name) that lives in a system application folder and whose code signature
/// is intact and made by Apple, a Developer ID or the Mac App Store, so a
/// bundle an approved app wrote or changed, even in /Applications, is never
/// started.
func requireScopedApplication(_ url: URL, _ bundle: Bundle) throws {
    guard let scope = appScope else { return }
    let path = url.resolvingSymlinksInPath().standardizedFileURL.path
    let inside = scopedApplicationFolders.contains { folder in path == folder || path.hasPrefix(folder + "/") }
    if !inside {
        throw HelperError(
            code: "LOCAL_CONSENT_OFF",
            message: "\(url.lastPathComponent) lives outside the system application folders, so a Steward may not start it; start it yourself",
            detail: ["reason": "user_writable_program"]
        )
    }
    // The app's own identity, never the file name it was found by.
    let names = [
        bundle.bundleIdentifier,
        bundle.object(forInfoDictionaryKey: "CFBundleName") as? String,
        bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String,
    ].compactMap { $0?.lowercased() }
    if !names.contains(where: { scope.contains($0) }) {
        throw notOnAllowList(url.deletingPathExtension().lastPathComponent)
    }
    if !signedByAppleOrDeveloperId(url) {
        throw HelperError(
            code: "LOCAL_CONSENT_OFF",
            message: "\(url.lastPathComponent) has no intact Apple or Developer ID signature, so a Steward may not start it; start it yourself",
            detail: ["reason": "unsigned_program"]
        )
    }
}

/// Apple's own code, or code signed with a Developer ID Application or Mac
/// App Store certificate (not a development certificate).
let releaseSigningRequirement =
    "anchor apple or (anchor apple generic and (certificate leaf[field.1.2.840.113635.100.6.1.13] or certificate leaf[field.1.2.840.113635.100.6.1.9]))"

/// Whether the bundle's code signature is valid (sealed resources included)
/// and was made by Apple, a Developer ID or the Mac App Store.
func signedByAppleOrDeveloperId(_ url: URL) -> Bool {
    var code: SecStaticCode?
    guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code else { return false }
    var requirement: SecRequirement?
    guard SecRequirementCreateWithString(releaseSigningRequirement as CFString, [], &requirement) == errSecSuccess,
          let requirement else { return false }
    // Every architecture and all nested code (frameworks, helpers), strictly.
    let flags = SecCSFlags(rawValue: UInt32(kSecCSCheckAllArchitectures) | UInt32(kSecCSCheckNestedCode) | UInt32(kSecCSStrictValidate))
    return SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess
}
