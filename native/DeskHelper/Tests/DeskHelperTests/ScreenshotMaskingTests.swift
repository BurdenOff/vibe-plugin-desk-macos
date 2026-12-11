import CoreGraphics
import DeskHelperCore
import XCTest

/// A scripted AX inspector returning sequential results across before/after
/// capture checks so tests can exercise both stable and scrolled/shifted fields.
private final class SequenceInspector: SensitiveFieldInspector {
    private var responses: [Result<[CGRect], MaskingError>]

    init(_ responses: [Result<[CGRect], MaskingError>]) {
        self.responses = responses
    }

    func sensitiveRects(
        for pids: Set<pid_t>,
        capturedWindows: [CapturedWindowFrame],
        displayFrame: CGRect
    ) throws -> [CGRect] {
        let next = responses.count > 1 ? responses.removeFirst() : responses[0]
        switch next {
        case .success(let rects): return rects
        case .failure(let err): throw err
        }
    }
}

/// Build a solid-colour RGBA8 CGImage of size `width x height`.
private func makeSolidImage(
    width: Int,
    height: Int,
    r: CGFloat,
    g: CGFloat,
    b: CGFloat
) throws -> CGImage {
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
        throw MaskingError.renderFailed("could not allocate test image")
    }
    ctx.setFillColor(CGColor(colorSpace: colorSpace, components: [r, g, b, 1])!)
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    guard let img = ctx.makeImage() else {
        throw MaskingError.renderFailed("could not create test image")
    }
    return img
}

/// Read RGB bytes at top-left pixel `(x, y)` of a CGImage.
private func pixelRGB(in image: CGImage, x: Int, y: Int) -> (UInt8, UInt8, UInt8) {
    let width = image.width
    let height = image.height
    let bytesPerRow = width * 4
    var pixels = [UInt8](repeating: 0, count: bytesPerRow * height)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.premultipliedLast.rawValue
    pixels.withUnsafeMutableBytes { raw in
        guard let ctx = CGContext(
            data: raw.baseAddress,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: bytesPerRow,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            XCTFail("could not read back pixels")
            return
        }
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
    }
    let offset = y * bytesPerRow + x * 4
    return (pixels[offset], pixels[offset + 1], pixels[offset + 2])
}

final class ScreenshotMaskingTests: XCTestCase {
    func testSensitiveFieldDetection() {
        XCTAssertTrue(isSensitiveField(role: "AXSecureTextField", subrole: nil, labels: []))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: "AXSecureTextField", labels: []))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["API Key"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextArea", subrole: nil, labels: [nil, "One-time passcode"]))
        XCTAssertTrue(isSensitiveField(role: "AXComboBox", subrole: nil, labels: ["Secret token"]))
        XCTAssertTrue(isSensitiveField(role: "AXIncrementor", subrole: nil, labels: ["PIN"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["PINCode"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["pinCode"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["Pass Code"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["userPin"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["login_pin"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["pin_code"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["API - Key"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["Pass  Code"]))
        XCTAssertTrue(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["Card / Number"]))
        XCTAssertFalse(isSensitiveField(role: "AXIncrementor", subrole: nil, labels: ["Quantity"]))
        XCTAssertFalse(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["First Name", "Address"]))
        XCTAssertFalse(isSensitiveField(role: "AXStaticText", subrole: nil, labels: ["Password"]))
        XCTAssertFalse(isSensitiveField(role: "AXWebArea", subrole: nil, labels: ["Reset password"]))
    }

    /// BOFF-18783: an approved window covered by an unapproved app is captured
    /// whole by ScreenCaptureKit. Even though the scoped snapshot leaves the
    /// covered sensitive fields out (`isElementVisibleInScope == false`),
    /// screenshot masking MUST still black out the full sensitive fields across
    /// the captured window.
    func testCoveredSensitiveFieldsAreMaskedEvenWhenScopedSnapshotOmitsThem() async throws {
        let approvedPid: pid_t = 100
        let coveringUnapprovedPid: pid_t = 200
        let displayFrame = CGRect(x: 0, y: 0, width: 400, height: 300)

        let approvedWindow = CapturedWindowFrame(
            windowID: 1,
            pid: approvedPid,
            frame: CGRect(x: 20, y: 20, width: 320, height: 240)
        )
        // Unapproved app sits in front of the right/bottom portion of the approved window.
        let unapprovedCover = CGRect(x: 100, y: 40, width: 220, height: 200)
        let layers = [
            ScreenLayer(pid: coveringUnapprovedPid, bounds: unapprovedCover),
            ScreenLayer(pid: approvedPid, bounds: approvedWindow.frame),
        ]

        // 1) Fully covered password field inside the approved window.
        let coveredPasswordRect = CGRect(x: 120, y: 80, width: 140, height: 30)
        // 2) Partly covered API-key field whose centre is covered by the other app.
        let partlyCoveredSecretRect = CGRect(x: 70, y: 150, width: 100, height: 30)
        // 3) Uncovered non-sensitive area of the approved window.
        let safePoint = (x: 40, y: 40)

        // Precondition: the scoped snapshot omits BOTH sensitive fields because
        // another app covers their centres.
        XCTAssertFalse(
            isElementVisibleInScope(
                coveredPasswordRect,
                pid: approvedPid,
                approvedPids: [approvedPid],
                layers: layers
            )
        )
        XCTAssertFalse(
            isElementVisibleInScope(
                partlyCoveredSecretRect,
                pid: approvedPid,
                approvedPids: [approvedPid],
                layers: layers
            )
        )
        XCTAssertTrue(
            isElementVisibleInScope(
                CGRect(x: 30, y: 30, width: 20, height: 20),
                pid: approvedPid,
                approvedPids: [approvedPid],
                layers: layers
            )
        )

        // Captured image is 2x Retina (800x600) painted bright cyan so any
        // unmasked pixel stands out immediately against black (0, 0, 0).
        let captured = try makeSolidImage(width: 800, height: 600, r: 0, g: 1, b: 1)
        let inspector = SequenceInspector([
            .success([coveredPasswordRect, partlyCoveredSecretRect]),
            .success([coveredPasswordRect, partlyCoveredSecretRect]),
            .success([partlyCoveredSecretRect, coveredPasswordRect]),
        ])

        let (masked, count) = try await captureAndMaskScreenshot(
            displayFrame: displayFrame,
            capturedWindowsBefore: [approvedWindow],
            capturedWindowsAfter: { [approvedWindow] },
            accessibilityTrusted: { true },
            inspector: inspector,
            capture: { captured }
        )
        XCTAssertEqual(count, 2)

        // Covered password field is solid black in 2x Retina pixel space (240..520, 160..220).
        XCTAssertEqual(pixelRGB(in: masked, x: 245, y: 165).0, 0)
        XCTAssertEqual(pixelRGB(in: masked, x: 245, y: 165).1, 0)
        XCTAssertEqual(pixelRGB(in: masked, x: 245, y: 165).2, 0)
        XCTAssertEqual(pixelRGB(in: masked, x: 515, y: 215).1, 0)

        // Partly covered secret field is masked across BOTH its uncovered left
        // edge (x=70..100 -> px 140..200) and its covered right half (px 200..340).
        XCTAssertEqual(pixelRGB(in: masked, x: 145, y: 315).1, 0)
        XCTAssertEqual(pixelRGB(in: masked, x: 335, y: 355).1, 0)

        // Pixels outside verified window bounds (e.g. x=5, y=5) are forced pure black.
        XCTAssertEqual(pixelRGB(in: masked, x: 10, y: 10).1, 0)

        // Uncovered non-sensitive pixel of the approved window remains intact (cyan).
        let safe = pixelRGB(in: masked, x: safePoint.x * 2, y: safePoint.y * 2)
        XCTAssertEqual(safe.0, 0)
        XCTAssertGreaterThan(safe.1, 200)
        XCTAssertGreaterThan(safe.2, 200)
    }

    func testUnmatchedAndMissingWindowIDCapturedWindowsAreMaskedInFull() {
        let sameFrame = CGRect(x: 10, y: 10, width: 200, height: 150)
        let win1 = CapturedWindowFrame(windowID: 1, pid: 100, frame: sameFrame)
        let win2 = CapturedWindowFrame(windowID: 2, pid: 100, frame: sameFrame)
        // With exact windowID: win1 matches AX1, while overlapping win2 (no AX root) is masked in full.
        XCTAssertEqual(
            unmatchedCapturedFrames(
                captured: [win1, win2],
                inspected: [InspectedAxWindow(windowID: 1, frame: sameFrame)]
            ),
            [win2.frame]
        )
        // Without windowID: even a single same-frame AX root is NOT trusted (could be a
        // background/minimized window while the actual captured window failed AX inspection),
        // so the captured window is masked in full.
        XCTAssertEqual(
            unmatchedCapturedFrames(
                captured: [win1],
                inspected: [InspectedAxWindow(windowID: nil, frame: sameFrame)]
            ),
            [win1.frame]
        )
        XCTAssertEqual(
            unmatchedCapturedFrames(
                captured: [win1, win2],
                inspected: [InspectedAxWindow(windowID: nil, frame: sameFrame)]
            ),
            [win1.frame, win2.frame]
        )
        // Stale AX geometry: even when CGWindowID matches, a disagreed frame
        // must not trust field-level rects and masks the captured window in full.
        let shiftedFrame = CGRect(x: 40, y: 10, width: 200, height: 150)
        XCTAssertEqual(
            unmatchedCapturedFrames(
                captured: [win1],
                inspected: [InspectedAxWindow(windowID: 1, frame: shiftedFrame)]
            ),
            [win1.frame]
        )
    }

    func testNonZeroDisplayOriginCoordinateMapping() {
        let displayFrame = CGRect(x: 1440, y: 100, width: 200, height: 100)
        let secret = CGRect(x: 1460, y: 120, width: 40, height: 20)
        let px = mapScreenRectToImagePixels(secret, displayFrame: displayFrame, imageWidth: 400, imageHeight: 200)
        XCTAssertEqual(px, CGRect(x: 40, y: 40, width: 80, height: 40))
    }

    func testDiscardsImageOnEnumerationFailureAccessibilityOffIncompleteShiftOrPixelBounce() async throws {
        let displayFrame = CGRect(x: 0, y: 0, width: 200, height: 100)
        let winBefore = CapturedWindowFrame(windowID: 7, pid: 100, frame: CGRect(x: 10, y: 10, width: 100, height: 80))
        let winMoved = CapturedWindowFrame(windowID: 7, pid: 100, frame: CGRect(x: 30, y: 10, width: 100, height: 80))
        let imgA = try makeSolidImage(width: 200, height: 100, r: 1, g: 1, b: 1)
        let imgB = try makeSolidImage(width: 200, height: 100, r: 0.9, g: 1, b: 1)

        // Window enumeration failure (nil) before capture must NOT look empty.
        do {
            _ = try await captureAndMaskScreenshot(
                displayFrame: displayFrame,
                capturedWindowsBefore: nil,
                capturedWindowsAfter: { nil },
                accessibilityTrusted: { true },
                inspector: SequenceInspector([.success([])]),
                capture: { imgA }
            )
            XCTFail("expected incompleteInspection")
        } catch let err as MaskingError {
            XCTAssertEqual(err, .incompleteInspection("could not enumerate on-screen windows before capture"))
        }

        // Accessibility off discards image.
        do {
            _ = try await captureAndMaskScreenshot(
                displayFrame: displayFrame,
                capturedWindowsBefore: [winBefore],
                capturedWindowsAfter: { [winBefore] },
                accessibilityTrusted: { false },
                inspector: SequenceInspector([.success([])]),
                capture: { imgA }
            )
            XCTFail("expected accessibilityUnavailable")
        } catch let err as MaskingError {
            XCTAssertEqual(err, .accessibilityUnavailable)
        }

        // Incomplete AX read discards image.
        do {
            _ = try await captureAndMaskScreenshot(
                displayFrame: displayFrame,
                capturedWindowsBefore: [winBefore],
                capturedWindowsAfter: { [winBefore] },
                accessibilityTrusted: { true },
                inspector: SequenceInspector([.failure(.incompleteInspection("AX error"))]),
                capture: { imgA }
            )
            XCTFail("expected incompleteInspection")
        } catch let err as MaskingError {
            XCTAssertEqual(err, .incompleteInspection("AX error"))
        }

        // Outer window moved during capture discards image.
        do {
            _ = try await captureAndMaskScreenshot(
                displayFrame: displayFrame,
                capturedWindowsBefore: [winBefore],
                capturedWindowsAfter: { [winMoved] },
                accessibilityTrusted: { true },
                inspector: SequenceInspector([.success([]), .success([])]),
                capture: { imgA }
            )
            XCTFail("expected windowsChanged")
        } catch let err as MaskingError {
            XCTAssertEqual(err, .windowsChanged)
        }

        // Sensitive field scrolled inside a stationary window discards image.
        do {
            _ = try await captureAndMaskScreenshot(
                displayFrame: displayFrame,
                capturedWindowsBefore: [winBefore],
                capturedWindowsAfter: { [winBefore] },
                accessibilityTrusted: { true },
                inspector: SequenceInspector([
                    .success([CGRect(x: 20, y: 20, width: 60, height: 20)]),
                    .success([CGRect(x: 20, y: 40, width: 60, height: 20)]),
                ]),
                capture: { imgA }
            )
            XCTFail("expected windowsChanged when sensitive field scrolled")
        } catch let err as MaskingError {
            XCTAssertEqual(err, .windowsChanged)
        }

        // Sensitive field bounced back to its starting position before the
        // second AX walk: endpoint rects match, but confirming capture pixels
        // differ inside the window -> retried (throws windowsChanged) when
        // fallback is off, and masked in full on the final attempt while
        // preserving other stable approved windows.
        var captures = 0
        do {
            _ = try await captureAndMaskScreenshot(
                displayFrame: displayFrame,
                capturedWindowsBefore: [winBefore],
                capturedWindowsAfter: { [winBefore] },
                accessibilityTrusted: { true },
                inspector: SequenceInspector([
                    .success([CGRect(x: 20, y: 20, width: 60, height: 20)]),
                    .success([CGRect(x: 20, y: 20, width: 60, height: 20)]),
                    .success([CGRect(x: 20, y: 20, width: 60, height: 20)]),
                ]),
                maskUnstableWindowsOnFinalAttempt: false,
                capture: {
                    captures += 1
                    return captures == 1 ? imgA : imgB
                }
            )
            XCTFail("expected windowsChanged when confirming frame pixels differ")
        } catch let err as MaskingError {
            XCTAssertEqual(err, .windowsChanged)
        }

        // Final-attempt conservative fallback: pixels changed ONLY inside an
        // animating window `winBefore` while `stableWin` stayed identical ->
        // `winBefore` is masked in full while `stableWin` remains visible.
        let stableWin = CapturedWindowFrame(windowID: 8, pid: 100, frame: CGRect(x: 120, y: 10, width: 70, height: 80))
        let stableFrame = try makeSolidImage(width: 200, height: 100, r: 0, g: 1, b: 0)
        // Paint only winBefore's interior differently in frame2.
        let (changedFrame, _) = try blackOutRects(
            in: stableFrame,
            screenRects: [CGRect(x: 25, y: 25, width: 20, height: 20)],
            displayFrame: displayFrame
        )
        var fallbackCaptures = 0
        let (fallbackMasked, fallbackCount) = try await captureAndMaskScreenshot(
            displayFrame: displayFrame,
            capturedWindowsBefore: [winBefore, stableWin],
            capturedWindowsAfter: { [winBefore, stableWin] },
            accessibilityTrusted: { true },
            inspector: SequenceInspector([.success([]), .success([]), .success([])]),
            maskUnstableWindowsOnFinalAttempt: true,
            capture: {
                fallbackCaptures += 1
                return fallbackCaptures == 1 ? stableFrame : changedFrame
            }
        )
        XCTAssertEqual(fallbackCount, 1)
        // Changing window `winBefore` (10..110, 10..90) is masked solid black.
        XCTAssertEqual(pixelRGB(in: fallbackMasked, x: 50, y: 50).1, 0)
        // Stable window `stableWin` (120..190, 10..90) stays intact (green).
        XCTAssertGreaterThan(pixelRGB(in: fallbackMasked, x: 150, y: 50).1, 200)
    }

    func testOccludedRegionsOfCoveredApprovedWindowAreBlackedOut() async throws {
        let approvedPid: pid_t = 100
        let coveringPid: pid_t = 200
        let displayFrame = CGRect(x: 0, y: 0, width: 400, height: 300)
        let approvedWindow = CapturedWindowFrame(
            windowID: 1,
            pid: approvedPid,
            frame: CGRect(x: 20, y: 20, width: 300, height: 220)
        )
        let coveringRect = CGRect(x: 160, y: 40, width: 200, height: 180)
        let layers = [
            ScreenLayer(windowID: 2, pid: coveringPid, bounds: coveringRect),
            ScreenLayer(windowID: 1, pid: approvedPid, bounds: approvedWindow.frame),
        ]
        // Also verify same-frame vs partial-overlap approved windows separated
        // by an unapproved window: foreground approved windows are NOT blacked
        // out by background occlusion, while exposed covered regions of the
        // lower approved window ARE blacked out.
        let upperApproved = CapturedWindowFrame(
            windowID: 10,
            pid: approvedPid,
            frame: CGRect(x: 20, y: 20, width: 200, height: 220)
        )
        let lowerApproved = CapturedWindowFrame(windowID: 11, pid: approvedPid, frame: approvedWindow.frame)
        let sandwichedLayers = [
            ScreenLayer(windowID: 10, pid: approvedPid, bounds: upperApproved.frame),
            ScreenLayer(windowID: 2, pid: coveringPid, bounds: coveringRect),
            ScreenLayer(windowID: 11, pid: approvedPid, bounds: lowerApproved.frame),
        ]
        // coveringRect is x=160..360, y=40..220; lowerApproved is x=20..320, y=20..240
        // -> overlap is x=160..320, y=40..220. upperApproved covers x=20..220, y=20..240,
        // so ONLY the exposed portion x=220..320, y=40..220 is occluded!
        XCTAssertEqual(
            occludedRectsForApprovedWindows(
                captured: [upperApproved, lowerApproved],
                layers: sandwichedLayers,
                approvedPids: [approvedPid]
            ),
            [CGRect(x: 220, y: 40, width: 100, height: 180)]
        )
        let occ = occludedRectsForApprovedWindows(
            captured: [approvedWindow],
            layers: layers,
            approvedPids: [approvedPid]
        )
        XCTAssertEqual(occ, [CGRect(x: 160, y: 40, width: 160, height: 180)])

        let captured = try makeSolidImage(width: 400, height: 300, r: 0, g: 1, b: 1)
        let (masked, count) = try await captureAndMaskScreenshot(
            displayFrame: displayFrame,
            capturedWindowsBefore: [approvedWindow],
            capturedWindowsAfter: { [approvedWindow] },
            occludingRectsBefore: occ,
            occludingRectsAfter: { occ },
            accessibilityTrusted: { true },
            inspector: SequenceInspector([.success([]), .success([]), .success([])]),
            capture: { captured }
        )
        XCTAssertEqual(count, 1)
        // Covered region (160..320, 40..220) is blacked out even without AX entries.
        XCTAssertEqual(pixelRGB(in: masked, x: 200, y: 100).1, 0)
        // Uncovered region (40, 40) stays intact.
        XCTAssertGreaterThan(pixelRGB(in: masked, x: 40, y: 40).1, 200)
    }

    func testOptionalLabelAxErrorPolicy() {
        // Unsupported (-25205) and noValue (-25212) are absent for any attribute.
        for attr in ["AXDescription", "AXTitle", "AXRole", "AXChildren"] {
            XCTAssertEqual(
                classifyOptionalLabelAxError(-25205, attribute: attr, advertisedAttributes: nil),
                .absent
            )
            XCTAssertEqual(
                classifyOptionalLabelAxError(-25212, attribute: attr, advertisedAttributes: nil),
                .absent
            )
        }
        // kAXErrorFailure (-25200) on an optional label attribute is `.absent`
        // ONLY when `AXAttributeNames` proves the element does not advertise it.
        for attr in ["AXTitle", "AXDescription", "AXPlaceholderValue", "AXIdentifier", "AXHelp"] {
            XCTAssertEqual(
                classifyOptionalLabelAxError(-25200, attribute: attr, advertisedAttributes: ["AXRole", "AXValue"]),
                .absent
            )
            // When advertised (or attribute names unreadable), fail closed by
            // masking the affected element rather than assuming non-sensitive.
            XCTAssertEqual(
                classifyOptionalLabelAxError(-25200, attribute: attr, advertisedAttributes: ["AXRole", attr]),
                .unreadableMaskElement
            )
            XCTAssertEqual(
                classifyOptionalLabelAxError(-25200, attribute: attr, advertisedAttributes: nil),
                .unreadableMaskElement
            )
        }
        // Structural attributes must still return nil (discard whole screenshot) on -25200.
        for attr in ["AXRole", "AXSubrole", "AXWindows", "AXChildren", "AXPosition", "AXSize", "AXTitleUIElement", "AXValue"] {
            XCTAssertNil(
                classifyOptionalLabelAxError(-25200, attribute: attr, advertisedAttributes: [])
            )
        }
        // Systemic AX errors must still return nil (discard whole screenshot) even for optional label reads.
        for err: Int32 in [-25204, -25208, -25211, -25202, -25201] {
            XCTAssertNil(
                classifyOptionalLabelAxError(err, attribute: "AXDescription", advertisedAttributes: [])
            )
        }
    }
}
