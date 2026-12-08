// Full-window sensitive-field masking for macOS screenshots (BOFF-18783).
//
// ScreenCaptureKit composes a scoped screenshot from the approved apps'
// windows only, on black, so an approved window that another app covers is
// drawn whole — including areas whose elements the scoped Accessibility
// snapshot left out because another app covered their centre (`shownInScope`).
//
// Masking therefore:
//   1. Captures strictly the verified window set (`capturedWindowsBefore`) and
//      inspects the full Accessibility tree of every captured approved window
//      on the captured display (ignoring occlusion, never skipping covered
//      elements) before and after capture;
//   2. Matches every captured window by CGWindowID (or strict 1-to-1
//      unambiguous frame match) to an inspected AX root whose child subtree
//      was actually readable, masking any unmatched or ambiguous window in full;
//   3. Captures a confirming frame after the second AX walk and verifies
//      pixel-exact equality per captured window (and across pixels outside
//      tracked windows), retrying on momentary shifts and conservatively
//      masking any continuously changing window in full on the final attempt
//      so neither scrolled/bounced sensitive fields nor uninspected pixels
//      can ever escape unmasked.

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

/// An Accessibility window root that was walked completely during masking,
/// carrying its `CGWindowID` when available plus its screen frame.
public struct InspectedAxWindow: Equatable {
    public let windowID: CGWindowID?
    public let frame: CGRect

    public init(windowID: CGWindowID?, frame: CGRect) {
        self.windowID = windowID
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
public let sensitiveTextInputRoles: Set<String> = [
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
    guard let role, sensitiveTextInputRoles.contains(role) else { return false }
    for raw in labels {
        guard let text = raw, !text.isEmpty else { continue }
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        if secretNameRegex.firstMatch(in: text, options: [], range: range) != nil {
            return true
        }
    }
    return false
}

/// Whether a captured CGWindow frame matches an inspected AXWindow frame
/// within a small point tolerance (to allow sub-point rounding differences).
public func windowFramesMatch(_ a: CGRect, _ b: CGRect, tolerance: CGFloat = 2.0) -> Bool {
    abs(a.origin.x - b.origin.x) <= tolerance
        && abs(a.origin.y - b.origin.y) <= tolerance
        && abs(a.size.width - b.size.width) <= tolerance
        && abs(a.size.height - b.size.height) <= tolerance
}

/// Captured windows that cannot be uniquely matched to an inspected AX window
/// root (preferring exact `CGWindowID` matching, and requiring an unambiguous
/// 1-to-1 frame match only when `windowID` is unavailable) and therefore must
/// be masked in full so no uninspected or overlapping window can expose pixels.
public func unmatchedCapturedFrames(
    captured: [CapturedWindowFrame],
    inspected: [InspectedAxWindow]
) -> [CGRect] {
    var matchedCaptured = Set<Int>()
    var usedInspected = Set<Int>()

    // Pass 1: exact CGWindowID match (unambiguous by construction).
    for (ci, win) in captured.enumerated() {
        if let ai = inspected.indices.first(where: { !usedInspected.contains($0) && inspected[$0].windowID == win.windowID }) {
            matchedCaptured.insert(ci)
            usedInspected.insert(ai)
        }
    }

    // Pass 2: for inspected AX windows without a CGWindowID, accept only a
    // strict 1-to-1 unambiguous frame match; any overlap or ambiguity leaves
    // the captured window(s) unmatched so they are masked in full.
    let remainingCaptured = captured.indices.filter { !matchedCaptured.contains($0) }
    let remainingInspected = inspected.indices.filter { !usedInspected.contains($0) && inspected[$0].windowID == nil }
    var axCandidatesByCaptured: [Int: [Int]] = [:]
    var capturedCandidatesByAx: [Int: [Int]] = [:]
    for ci in remainingCaptured {
        for ai in remainingInspected where windowFramesMatch(captured[ci].frame, inspected[ai].frame) {
            axCandidatesByCaptured[ci, default: []].append(ai)
            capturedCandidatesByAx[ai, default: []].append(ci)
        }
    }
    for ci in remainingCaptured {
        if let axs = axCandidatesByCaptured[ci], axs.count == 1,
           let ai = axs.first,
           capturedCandidatesByAx[ai]?.count == 1 {
            matchedCaptured.insert(ci)
            usedInspected.insert(ai)
        }
    }

    return captured.indices
        .filter { !matchedCaptured.contains($0) }
        .map { captured[$0].frame }
}

/// Canonical deterministic ordering of rectangles intersecting `displayFrame`
/// for before/after equality checks.
public func normalizeMaskRects(_ rects: [CGRect], displayFrame: CGRect) -> [CGRect] {
    rects
        .map { $0.intersection(displayFrame) }
        .filter { !$0.isNull && $0.width > 0 && $0.height > 0 }
        .sorted { a, b in
            if a.origin.x != b.origin.x { return a.origin.x < b.origin.x }
            if a.origin.y != b.origin.y { return a.origin.y < b.origin.y }
            if a.size.width != b.size.width { return a.size.width < b.size.width }
            return a.size.height < b.size.height
        }
}

/// Reasons a screenshot must be discarded rather than returned unmasked.
public enum MaskingError: Error, Equatable {
    case accessibilityUnavailable
    case cancelled
    case incompleteInspection(String)
    case windowsChanged
    case renderFailed(String)
}

/// Reads all sensitive-field (and any unmatched-window) screen rectangles
/// across the full Accessibility tree of every captured window on
/// `displayFrame` (including parts covered by other apps).
public protocol SensitiveFieldInspector {
    func sensitiveRects(
        for pids: Set<pid_t>,
        capturedWindows: [CapturedWindowFrame],
        displayFrame: CGRect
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

/// Render `image` into a normalized 8-bit RGBA byte buffer for exact pixel
/// comparison across confirming captures.
private func rgbaBytes(of image: CGImage) throws -> [UInt8] {
    let width = image.width
    let height = image.height
    guard width > 0, height > 0 else {
        throw MaskingError.renderFailed("screenshot has zero dimensions")
    }
    let bytesPerRow = width * 4
    var pixels = [UInt8](repeating: 0, count: bytesPerRow * height)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
    let drawn: Bool = pixels.withUnsafeMutableBytes { raw in
        guard let ctx = CGContext(
            data: raw.baseAddress,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return false
        }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return true
    }
    guard drawn else {
        throw MaskingError.renderFailed("could not normalize captured pixels")
    }
    return pixels
}

/// Result of comparing two captured frames against the tracked windows.
public struct PixelStabilityResult: Equatable {
    /// Captured windows whose interior pixels differed between the two frames.
    public let unstableWindowFrames: [CGRect]
    /// True if any pixel outside all tracked windows differed between frames
    /// (indicating an untracked surface drew into the image).
    public let untrackedPixelsChanged: Bool

    public init(unstableWindowFrames: [CGRect], untrackedPixelsChanged: Bool) {
        self.unstableWindowFrames = unstableWindowFrames
        self.untrackedPixelsChanged = untrackedPixelsChanged
    }
}

/// Compare two captured frames pixel-by-pixel against the tracked windows.
/// Identifies which tracked windows changed pixels AND whether any pixel
/// outside all tracked windows changed (which always requires discarding).
public func compareFramesAgainstWindows(
    _ a: CGImage,
    _ b: CGImage,
    windows: [CapturedWindowFrame],
    displayFrame: CGRect
) throws -> PixelStabilityResult {
    guard a.width == b.width, a.height == b.height else {
        return PixelStabilityResult(unstableWindowFrames: windows.map { $0.frame }, untrackedPixelsChanged: true)
    }
    let bytesA = try rgbaBytes(of: a)
    let bytesB = try rgbaBytes(of: b)
    if bytesA == bytesB {
        return PixelStabilityResult(unstableWindowFrames: [], untrackedPixelsChanged: false)
    }

    let width = a.width
    let height = a.height
    let pixelRects: [(frame: CGRect, minX: Int, minY: Int, maxX: Int, maxY: Int)] = windows.compactMap { win in
        guard let px = mapScreenRectToImagePixels(win.frame, displayFrame: displayFrame, imageWidth: width, imageHeight: height) else {
            return nil
        }
        return (win.frame, Int(px.minX), Int(px.minY), Int(px.maxX), Int(px.maxY))
    }
    var unstableIndices = Set<Int>()
    var untrackedChanged = false
    let rowStride = width * 4

    for y in 0..<height {
        let rowBase = y * rowStride
        for x in 0..<width {
            let off = rowBase + x * 4
            if bytesA[off] == bytesB[off]
                && bytesA[off + 1] == bytesB[off + 1]
                && bytesA[off + 2] == bytesB[off + 2]
                && bytesA[off + 3] == bytesB[off + 3] {
                continue
            }
            var coveredByTracked = false
            for (idx, rect) in pixelRects.enumerated() {
                if x >= rect.minX && x < rect.maxX && y >= rect.minY && y < rect.maxY {
                    unstableIndices.insert(idx)
                    coveredByTracked = true
                }
            }
            if !coveredByTracked {
                untrackedChanged = true
            }
        }
    }

    let unstable = pixelRects.indices
        .filter { unstableIndices.contains($0) }
        .map { pixelRects[$0].frame }
    return PixelStabilityResult(unstableWindowFrames: unstable, untrackedPixelsChanged: untrackedChanged)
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

/// Capture and mask all sensitive fields across every captured approved window
/// in a scoped macOS screenshot:
///   1. Enumerates windows and inspects AX sensitive fields BEFORE capture;
///   2. Captures `frame1`;
///   3. Re-enumerates windows and re-inspects AX sensitive fields AFTER `frame1`;
///   4. Captures a confirming `frame2` and compares pixels against `frame1`:
///      - If pixels outside tracked windows changed, always discard (`windowsChanged`);
///      - If pixels inside a tracked window changed and `maskUnstableWindowsOnFinalAttempt`
///        is `false`, throw `windowsChanged` so the caller retries;
///      - If `maskUnstableWindowsOnFinalAttempt` is `true` (final attempt with
///        stable windows and AX rects), conservatively mask every changing window
///        in full rather than failing the entire display for an animating chart/video;
///   5. Blacks out all verified sensitive (and any unstable/unmatched) rectangles.
public func captureAndMaskScreenshot(
    displayFrame: CGRect,
    capturedWindowsBefore: [CapturedWindowFrame]?,
    capturedWindowsAfter: () -> [CapturedWindowFrame]?,
    accessibilityTrusted: () -> Bool,
    inspector: SensitiveFieldInspector,
    maskUnstableWindowsOnFinalAttempt: Bool = false,
    capture: () async throws -> CGImage
) async throws -> (image: CGImage, maskedCount: Int) {
    guard accessibilityTrusted() else {
        throw MaskingError.accessibilityUnavailable
    }
    guard let before = capturedWindowsBefore else {
        throw MaskingError.incompleteInspection("could not enumerate on-screen windows before capture")
    }
    let pids = Set(before.map { $0.pid })
    let rectsBefore = before.isEmpty
        ? []
        : normalizeMaskRects(
            try inspector.sensitiveRects(for: pids, capturedWindows: before, displayFrame: displayFrame),
            displayFrame: displayFrame
        )

    let frame1 = try await capture()

    guard accessibilityTrusted() else {
        throw MaskingError.accessibilityUnavailable
    }
    guard let after = capturedWindowsAfter() else {
        throw MaskingError.incompleteInspection("could not enumerate on-screen windows after capture")
    }
    guard after == before else {
        throw MaskingError.windowsChanged
    }
    let rectsAfter = before.isEmpty
        ? []
        : normalizeMaskRects(
            try inspector.sensitiveRects(for: pids, capturedWindows: after, displayFrame: displayFrame),
            displayFrame: displayFrame
        )
    guard rectsAfter == rectsBefore else {
        throw MaskingError.windowsChanged
    }

    // Confirming capture after the second AX walk.
    let frame2 = try await capture()
    let stability = try compareFramesAgainstWindows(frame1, frame2, windows: before, displayFrame: displayFrame)
    if stability.untrackedPixelsChanged {
        throw MaskingError.windowsChanged
    }

    var finalMasks = rectsAfter
    if !stability.unstableWindowFrames.isEmpty {
        if maskUnstableWindowsOnFinalAttempt {
            // Conservatively mask every window whose pixels kept changing in
            // full so animating non-sensitive windows do not discard the whole
            // display, while bounced/scrolled sensitive fields can never leak.
            finalMasks = normalizeMaskRects(finalMasks + stability.unstableWindowFrames, displayFrame: displayFrame)
        } else {
            throw MaskingError.windowsChanged
        }
    }

    if before.isEmpty {
        return (frame1, 0)
    }
    return try blackOutRects(in: frame1, screenRects: finalMasks, displayFrame: displayFrame)
}
