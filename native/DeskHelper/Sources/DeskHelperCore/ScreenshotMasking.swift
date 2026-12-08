// Full-window sensitive-field masking for macOS screenshots (BOFF-18783).
//
// ScreenCaptureKit composes a scoped screenshot from the approved apps'
// windows only, on black, so an approved window that another app covers is
// drawn whole — including areas whose elements the scoped Accessibility
// snapshot left out because another app covered their centre (`shownInScope`).
//
// Masking therefore inspects the full Accessibility tree of every captured
// approved window (never skipping covered elements) and blacks out every
// secure or secret-named field across the whole captured image. If
// Accessibility is off, any captured window cannot be inspected completely,
// or an approved window changes while masking runs, the image is discarded.

import CoreGraphics
import Foundation

/// A captured approved window's identity and screen frame (top-left origin,
/// screen points), used to verify geometry did not shift between capture and
/// sensitive-field masking.
public struct CapturedWindowFrame: Equatable {
    public let windowID: CGWindowID
    public let pid: pid_t
    public let frame: CGRect

    public init(windowID: CGWindowID, pid: pid_t, frame: CGRect) {
        self.windowID = windowID
        self.pid = pid
        self.frame = frame
    }
}

/// An on-screen window layer (front to back, top-left screen points), matching
/// `Scope.swift`'s `ScreenWindow`.
public struct ScreenLayer: Equatable {
    public let pid: pid_t
    public let bounds: CGRect

    public init(pid: pid_t, bounds: CGRect) {
        self.pid = pid
        self.bounds = bounds
    }
}

/// Pure equivalent of `Scope.swift`'s `shownInScope`: an element is kept in a
/// scoped snapshot only when its process is approved and its centre lies in a
/// window of that same process on top there.
public func isElementVisibleInScope(
    _ rect: CGRect?,
    pid: pid_t,
    approvedPids: Set<pid_t>,
    layers: [ScreenLayer]
) -> Bool {
    guard approvedPids.contains(pid) else { return false }
    guard let rect, rect.width > 0, rect.height > 0 else { return true }
    let centre = CGPoint(x: rect.midX, y: rect.midY)
    let topPid = layers.first { $0.bounds.contains(centre) }?.pid ?? 0
    return topPid == pid
}

/// Roles of text/input controls whose labels are checked for secret names.
private let textInputRoles: Set<String> = [
    "AXTextField",
    "AXTextArea",
    "AXComboBox",
    "AXSearchField",
]

/// Matches fields labelled as holding passwords, tokens, keys, codes or card
/// numbers (same vocabulary as `vibe-plugin-desk-windows`).
private let secretNameRegex: NSRegularExpression = {
    let pattern = #"pass(word|phrase|code)|secret|token|api.?key|otp|one.?time|card.?(number|no)|cvv|cvc|security.?code|pin\b"#
    // Static pattern literal; compile once at startup.
    return try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
}()

/// Whether an Accessibility element holds sensitive input that must be blacked
/// out in screenshots.
public func isSensitiveField(role: String?, subrole: String?, labels: [String?]) -> Bool {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        return true
    }
    guard let role, textInputRoles.contains(role) else { return false }
    for raw in labels {
        guard let text = raw, !text.isEmpty else { continue }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        if secretNameRegex.firstMatch(in: text, options: [], range: range) != nil {
            return true
        }
    }
    return false
}

/// Reasons a screenshot must be discarded rather than returned unmasked.
public enum MaskingError: Error, Equatable {
    case accessibilityUnavailable
    case incompleteInspection(String)
    case windowsChanged
    case renderFailed(String)
}

/// Reads all sensitive-field screen rectangles across the full Accessibility
/// tree of every captured window (including parts covered by other apps).
public protocol SensitiveFieldInspector {
    func sensitiveRects(
        for pids: Set<pid_t>,
        capturedWindows: [CapturedWindowFrame]
    ) throws -> [CGRect]
}

/// Map a screen-point rectangle (top-left display origin, matching AX and
/// CGDisplayBounds) into top-left pixel coordinates of a captured `CGImage`,
/// rounded outward to whole pixels and clamped to the image bounds.
public func mapScreenRectToImagePixels(
    _ rect: CGRect,
    displayFrame: CGRect,
    imageWidth: Int,
    imageHeight: Int
) -> CGRect? {
    guard imageWidth > 0, imageHeight > 0,
          displayFrame.width > 0, displayFrame.height > 0,
          rect.width > 0, rect.height > 0 else {
        return nil
    }
    let scaleX = CGFloat(imageWidth) / displayFrame.width
    let scaleY = CGFloat(imageHeight) / displayFrame.height
    let minX = max(0, floor((rect.minX - displayFrame.minX) * scaleX))
    let minY = max(0, floor((rect.minY - displayFrame.minY) * scaleY))
    let maxX = min(CGFloat(imageWidth), ceil((rect.maxX - displayFrame.minX) * scaleX))
    let maxY = min(CGFloat(imageHeight), ceil((rect.maxY - displayFrame.minY) * scaleY))
    guard maxX > minX, maxY > minY else { return nil }
    return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
}

/// Paint every rectangle in `screenRects` solid opaque black onto a copy of
/// `image` and return the masked image plus the number of rectangles painted.
public func blackOutRects(
    in image: CGImage,
    screenRects: [CGRect],
    displayFrame: CGRect
) throws -> (image: CGImage, maskedCount: Int) {
    let width = image.width
    let height = image.height
    guard width > 0, height > 0 else {
        throw MaskingError.renderFailed("screenshot has zero dimensions")
    }
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
    guard let ctx = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: width * 4,
        space: colorSpace,
        bitmapInfo: bitmapInfo
    ) else {
        throw MaskingError.renderFailed("could not create CoreGraphics context for masking")
    }
    ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    ctx.setFillColor(CGColor(colorSpace: colorSpace, components: [0, 0, 0, 1])!)
    var masked = 0
    for rect in screenRects {
        guard let px = mapScreenRectToImagePixels(
            rect,
            displayFrame: displayFrame,
            imageWidth: width,
            imageHeight: height
        ) else {
            continue
        }
        // CoreGraphics context origin is bottom-left; pixel rects are top-left.
        let cgY = CGFloat(height) - (px.origin.y + px.size.height)
        ctx.fill(CGRect(x: px.origin.x, y: cgY, width: px.size.width, height: px.size.height))
        masked += 1
    }
    guard let out = ctx.makeImage() else {
        throw MaskingError.renderFailed("could not finalize masked screenshot")
    }
    return (out, masked)
}

/// Mask all sensitive fields across every captured approved window in a scoped
/// macOS screenshot, failing closed (discarding the image) whenever full
/// masking cannot be established.
public func maskCapturedScreenshot(
    image: CGImage,
    displayFrame: CGRect,
    capturedWindowsBefore: [CapturedWindowFrame],
    capturedWindowsAfter: () -> [CapturedWindowFrame],
    accessibilityTrusted: Bool,
    inspector: SensitiveFieldInspector
) throws -> (image: CGImage, maskedCount: Int) {
    guard accessibilityTrusted else {
        throw MaskingError.accessibilityUnavailable
    }
    if capturedWindowsBefore.isEmpty {
        guard capturedWindowsAfter().isEmpty else {
            throw MaskingError.windowsChanged
        }
        return (image, 0)
    }
    let pids = Set(capturedWindowsBefore.map { $0.pid })
    let rects = try inspector.sensitiveRects(for: pids, capturedWindows: capturedWindowsBefore)
    guard capturedWindowsAfter() == capturedWindowsBefore else {
        throw MaskingError.windowsChanged
    }
    return try blackOutRects(in: image, screenRects: rects, displayFrame: displayFrame)
}
