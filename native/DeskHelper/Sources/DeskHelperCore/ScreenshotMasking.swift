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
    public let windowID: CGWindowID
    public let pid: pid_t
    public let bounds: CGRect

    public init(windowID: CGWindowID = 0, pid: pid_t, bounds: CGRect) {
        self.windowID = windowID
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
    "AXIncrementor",
]

/// Result of inspecting an optional descriptive label attribute on a text input
/// control during screenshot sensitive-field masking.
public enum OptionalLabelReadResult: Equatable {
    /// Attribute read succeeded with a string value.
    case value(String)
    /// Attribute is provably absent (`.attributeUnsupported`, `.noValue`, or
    /// `.failure` when `AXAttributeNames` succeeds and omits the attribute).
    case absent
    /// Attribute returned `kAXErrorFailure` (`-25200`) while advertised (or while
    /// `AXAttributeNames` could not prove absence). The caller must fail closed
    /// by masking the element's frame (or the enclosing window frame if the
    /// element has no readable frame) rather than assuming it is non-sensitive.
    case unreadableMaskElement
}

/// Optional descriptive label attributes inspected on text inputs to detect
/// password/token/OTP fields. Structural attributes (`AXWindows`, `AXRole`,
/// `AXSubrole`, `AXChildren`, `AXPosition`, `AXSize`, `AXTitleUIElement`,
/// `AXValue`) are never in this set and always fail closed by discarding the
/// screenshot on any AX error.
public let optionalLabelAxAttributes: Set<String> = [
    "AXTitle",
    "AXDescription",
    "AXPlaceholderValue",
    "AXIdentifier",
    "AXHelp",
]

/// Classify a non-success `AXError` raw status code on an optional descriptive
/// label read.
///
/// - `-25205` (`kAXErrorAttributeUnsupported`) and `-25212` (`kAXErrorNoValue`)
///   always return `.absent`.
/// - `-25200` (`kAXErrorFailure`) on an attribute in `optionalLabelAxAttributes`:
///   - returns `.absent` ONLY when `advertisedAttributes` was read cleanly and
///     does NOT contain `attribute` (proving the control does not expose it);
///   - otherwise returns `.unreadableMaskElement`, instructing the walker to
///     fail closed by masking that element's frame (never leaving a potentially
///     sensitive field unmasked).
/// - All other AX errors (`-25204` cannotComplete, `-25208` notImplemented,
///   `-25211` apiDisabled, `-25202` invalidUIElement, etc.) and all structural
///   attributes return `nil`, causing the walker to throw
///   `MaskingError.incompleteInspection` and discard the entire screenshot.
public func classifyOptionalLabelAxError(
    _ rawError: Int32,
    attribute: String,
    advertisedAttributes: Set<String>?
) -> OptionalLabelReadResult? {
    if rawError == -25205 || rawError == -25212 {
        return .absent
    }
    if rawError == -25200 && optionalLabelAxAttributes.contains(attribute) {
        if let advertised = advertisedAttributes, !advertised.contains(attribute) {
            return .absent
        }
        return .unreadableMaskElement
    }
    return nil
}

/// Matches fields labelled as holding passwords, tokens, keys, codes or card
/// numbers (same vocabulary as `vibe-plugin-desk-windows`, plus camelCase and
/// whitespace variants like `PINCode`, `pinCode`, `Pass Code`).
private let camelBoundaryRegex: NSRegularExpression = {
    return try! NSRegularExpression(pattern: #"([a-z])([A-Z])|([A-Z]+)([A-Z][a-z])"#, options: [])
}()

private let secretNameRegex: NSRegularExpression = {
    let pattern = #"pass.?(word|phrase|code)|secret|token|api.?key|otp|one.?time|card.?(number|no)|cvv|cvc|security.?code|\bpin\b"#
    // Static pattern literal; compile once at startup.
    return try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
}()

private let separatorRunRegex: NSRegularExpression = {
    return try! NSRegularExpression(pattern: #"[\s_./-]+"#, options: [])
}()

private func normalizeSecretLabel(_ text: String) -> String {
    let range1 = NSRange(text.startIndex..<text.endIndex, in: text)
    let split = camelBoundaryRegex.stringByReplacingMatches(in: text, options: [], range: range1, withTemplate: "$1$3 $2$4")
    let range2 = NSRange(split.startIndex..<split.endIndex, in: split)
    return separatorRunRegex.stringByReplacingMatches(in: split, options: [], range: range2, withTemplate: " ")
}

/// Whether an Accessibility element holds sensitive input that must be blacked
/// out in screenshots.
public func isSensitiveField(role: String?, subrole: String?, labels: [String?]) -> Bool {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        return true
    }
    guard let role, sensitiveTextInputRoles.contains(role) else { return false }
    for raw in labels {
        guard let text = raw, !text.isEmpty else { continue }
        let normalized = normalizeSecretLabel(text)
        let range = NSRange(normalized.startIndex..<normalized.endIndex, in: normalized)
        if secretNameRegex.firstMatch(in: normalized, options: [], range: range) != nil {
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

/// Captured windows that cannot be tied to an inspected AX window root by
/// exact `CGWindowID` with matching window geometry and therefore must be
/// masked in full so no uninspected, stale-geometry, background, or overlapping
/// window can expose pixels.
public func unmatchedCapturedFrames(
    captured: [CapturedWindowFrame],
    inspected: [InspectedAxWindow]
) -> [CGRect] {
    var inspectedByID: [CGWindowID: [CGRect]] = [:]
    for root in inspected {
        if let id = root.windowID {
            inspectedByID[id, default: []].append(root.frame)
        }
    }
    return captured
        .filter { win in
            guard let axFrames = inspectedByID[win.windowID] else {
                return true
            }
            return !axFrames.contains { windowFramesMatch(win.frame, $0) }
        }
        .map { $0.frame }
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
/// When `allowedFrames` is provided, every pixel outside those verified window
/// frames is also forced solid black by clipping the draw to `allowedFrames`.
public func blackOutRects(
    in image: CGImage,
    screenRects: [CGRect],
    displayFrame: CGRect,
    allowedFrames: [CGRect]? = nil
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
    let black = CGColor(colorSpace: colorSpace, components: [0, 0, 0, 1])!
    let fullRect = CGRect(x: 0, y: 0, width: width, height: height)
    ctx.setFillColor(black)
    ctx.fill(fullRect)
    if let allowedFrames {
        var clipRects: [CGRect] = []
        for frame in allowedFrames {
            if let px = mapScreenRectToImagePixels(
                frame,
                displayFrame: displayFrame,
                imageWidth: width,
                imageHeight: height
            ) {
                let cgY = CGFloat(height) - (px.origin.y + px.size.height)
                clipRects.append(CGRect(x: px.origin.x, y: cgY, width: px.size.width, height: px.size.height))
            }
        }
        if !clipRects.isEmpty {
            ctx.saveGState()
            ctx.clip(to: clipRects)
            ctx.draw(image, in: fullRect)
            ctx.restoreGState()
        }
    } else {
        ctx.draw(image, in: fullRect)
    }
    ctx.setFillColor(black)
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

/// Subtract `cut` from `rect`, returning 0 to 4 non-overlapping rectangles
/// covering the remainder of `rect`.
private func subtractRect(_ rect: CGRect, excluding cut: CGRect) -> [CGRect] {
    let hit = rect.intersection(cut)
    if hit.isNull || hit.width <= 0 || hit.height <= 0 {
        return [rect]
    }
    var out: [CGRect] = []
    if hit.minY > rect.minY {
        out.append(CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: hit.minY - rect.minY))
    }
    if hit.maxY < rect.maxY {
        out.append(CGRect(x: rect.minX, y: hit.maxY, width: rect.width, height: rect.maxY - hit.maxY))
    }
    if hit.minX > rect.minX {
        out.append(CGRect(x: rect.minX, y: hit.minY, width: hit.minX - rect.minX, height: hit.height))
    }
    if hit.maxX < rect.maxX {
        out.append(CGRect(x: hit.maxX, y: hit.minY, width: rect.maxX - hit.maxX, height: hit.height))
    }
    return out
}

/// Subtract all rectangles in `cuts` from `rect`.
private func subtractRects(_ rect: CGRect, excluding cuts: [CGRect]) -> [CGRect] {
    var pieces = [rect]
    for cut in cuts {
        var next: [CGRect] = []
        for piece in pieces {
            next.append(contentsOf: subtractRect(piece, excluding: cut))
        }
        pieces = next
        if pieces.isEmpty { break }
    }
    return pieces
}

/// Compute the regions of `captured` approved windows that are covered by any
/// non-approved window above them in front-to-back `layers` order (matching
/// each captured window strictly by `CGWindowID`), excluding regions covered by
/// an approved window sitting above the unapproved window so foreground
/// approved windows are never blacked out by background occlusion.
public func occludedRectsForApprovedWindows(
    captured: [CapturedWindowFrame],
    layers: [ScreenLayer],
    approvedPids: Set<pid_t>
) -> [CGRect] {
    var occluded: [CGRect] = []
    for win in captured {
        var aboveApproved: [CGRect] = []
        var covering: [CGRect] = []
        var foundWin = false
        for layer in layers {
            if layer.windowID == win.windowID {
                foundWin = true
                break
            }
            if approvedPids.contains(layer.pid) {
                aboveApproved.append(layer.bounds)
            } else {
                let hit = win.frame.intersection(layer.bounds)
                if !hit.isNull && hit.width > 0 && hit.height > 0 {
                    covering.append(contentsOf: subtractRects(hit, excluding: aboveApproved))
                }
            }
        }
        if foundWin {
            occluded.append(contentsOf: covering)
        } else {
            occluded.append(win.frame)
        }
    }
    return occluded
}

/// Capture and mask sensitive fields across every captured approved window in a
/// scoped macOS screenshot:
///   1. Enumerates windows, occlusion rects and AX sensitive fields BEFORE capture;
///   2. Captures `frame1`, re-inspects AX sensitive fields (`rectsMid`), waits
///      `confirmDelayNanoseconds`, and captures a confirming `frame2`;
///   3. Re-enumerates windows, occlusion rects and AX sensitive fields AFTER `frame2`;
///   4. Verifies `rectsBefore == rectsMid == rectsAfter` and compares `frame1`
///      and `frame2` pixel-for-pixel:
///      - If pixels outside tracked windows changed, always discard (`windowsChanged`);
///      - If pixels inside a tracked window changed and `maskUnstableWindowsOnFinalAttempt`
///        is `false`, throw `windowsChanged` so the caller retries;
///      - If `maskUnstableWindowsOnFinalAttempt` is `true` (final attempt with
///        stable windows and AX rects), conservatively mask every changing window
///        in full rather than failing the entire display for an animating chart/video;
///   5. Clips the output strictly to verified captured window frames and blacks
///      out all detected sensitive fields, occluded regions covered by
///      non-approved windows, and any unmatched/unstable windows.
public func captureAndMaskScreenshot(
    displayFrame: CGRect,
    capturedWindowsBefore: [CapturedWindowFrame]?,
    capturedWindowsAfter: () -> [CapturedWindowFrame]?,
    occludingRectsBefore: [CGRect] = [],
    occludingRectsAfter: () -> [CGRect]? = { [] },
    accessibilityTrusted: () -> Bool,
    inspector: SensitiveFieldInspector,
    maskUnstableWindowsOnFinalAttempt: Bool = false,
    confirmDelayNanoseconds: UInt64 = 0,
    capture: () async throws -> CGImage
) async throws -> (image: CGImage, maskedCount: Int) {
    guard accessibilityTrusted() else {
        throw MaskingError.accessibilityUnavailable
    }
    guard let before = capturedWindowsBefore else {
        throw MaskingError.incompleteInspection("could not enumerate on-screen windows before capture")
    }
    let pids = Set(before.map { $0.pid })
    let occBefore = normalizeMaskRects(occludingRectsBefore, displayFrame: displayFrame)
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
    let rectsMid = before.isEmpty
        ? []
        : normalizeMaskRects(
            try inspector.sensitiveRects(for: pids, capturedWindows: before, displayFrame: displayFrame),
            displayFrame: displayFrame
        )
    guard rectsMid == rectsBefore else {
        throw MaskingError.windowsChanged
    }

    if !before.isEmpty && confirmDelayNanoseconds > 0 {
        try await Task.sleep(nanoseconds: confirmDelayNanoseconds)
    }
    let frame2 = try await capture()

    guard accessibilityTrusted() else {
        throw MaskingError.accessibilityUnavailable
    }
    guard let after = capturedWindowsAfter() else {
        throw MaskingError.incompleteInspection("could not enumerate on-screen windows after capture")
    }
    guard after == before else {
        throw MaskingError.windowsChanged
    }
    guard let rawOccAfter = occludingRectsAfter() else {
        throw MaskingError.incompleteInspection("could not enumerate occluding windows after capture")
    }
    let occAfter = normalizeMaskRects(rawOccAfter, displayFrame: displayFrame)
    guard occAfter == occBefore else {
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

    let stability = try compareFramesAgainstWindows(frame1, frame2, windows: before, displayFrame: displayFrame)
    if stability.untrackedPixelsChanged {
        throw MaskingError.windowsChanged
    }

    var finalMasks = normalizeMaskRects(rectsAfter + occAfter, displayFrame: displayFrame)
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

    return try blackOutRects(
        in: frame2,
        screenRects: finalMasks,
        displayFrame: displayFrame,
        allowedFrames: before.map { $0.frame }
    )
}
