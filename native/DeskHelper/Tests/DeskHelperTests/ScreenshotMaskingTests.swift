import CoreGraphics
import DeskHelperCore
import XCTest

/// A mock AX inspector representing an approved app whose windows contain
/// sensitive fields (including fields covered by an unapproved app).
private struct StubInspector: SensitiveFieldInspector {
    let result: Result<[CGRect], MaskingError>

    func sensitiveRects(
        for pids: Set<pid_t>,
        capturedWindows: [CapturedWindowFrame]
    ) throws -> [CGRect] {
        switch result {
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
        XCTAssertFalse(isSensitiveField(role: "AXTextField", subrole: nil, labels: ["First Name", "Address"]))
        XCTAssertFalse(isSensitiveField(role: "AXStaticText", subrole: nil, labels: ["Password"]))
        XCTAssertFalse(isSensitiveField(role: "AXWebArea", subrole: nil, labels: ["Reset password"]))
    }

    /// BOFF-18783: an approved window covered by an unapproved app is captured
    /// whole by ScreenCaptureKit. Even though the scoped snapshot leaves the
    /// covered sensitive fields out (`isElementVisibleInScope == false`),
    /// screenshot masking MUST still black out the full sensitive fields across
    /// the captured window.
    func testCoveredSensitiveFieldsAreMaskedEvenWhenScopedSnapshotOmitsThem() throws {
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
        let inspector = StubInspector(result: .success([coveredPasswordRect, partlyCoveredSecretRect]))

        let (masked, count) = try maskCapturedScreenshot(
            image: captured,
            displayFrame: displayFrame,
            capturedWindowsBefore: [approvedWindow],
            capturedWindowsAfter: { [approvedWindow] },
            accessibilityTrusted: true,
            inspector: inspector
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

        // Uncovered non-sensitive pixel of the approved window remains intact (cyan).
        let safe = pixelRGB(in: masked, x: safePoint.x * 2, y: safePoint.y * 2)
        XCTAssertEqual(safe.0, 0)
        XCTAssertGreaterThan(safe.1, 200)
        XCTAssertGreaterThan(safe.2, 200)
    }

    func testNonZeroDisplayOriginCoordinateMapping() throws {
        let displayFrame = CGRect(x: 1440, y: 100, width: 200, height: 100)
        let secret = CGRect(x: 1460, y: 120, width: 40, height: 20)
        let px = mapScreenRectToImagePixels(secret, displayFrame: displayFrame, imageWidth: 400, imageHeight: 200)
        XCTAssertEqual(px, CGRect(x: 40, y: 40, width: 80, height: 40))
    }

    func testDiscardsImageWhenAccessibilityOffOrInspectionIncompleteOrWindowsMoved() throws {
        let displayFrame = CGRect(x: 0, y: 0, width: 200, height: 100)
        let winBefore = CapturedWindowFrame(windowID: 7, pid: 100, frame: CGRect(x: 10, y: 10, width: 100, height: 80))
        let winMoved = CapturedWindowFrame(windowID: 7, pid: 100, frame: CGRect(x: 30, y: 10, width: 100, height: 80))
        let img = try makeSolidImage(width: 200, height: 100, r: 1, g: 1, b: 1)

        XCTAssertThrowsError(
            try maskCapturedScreenshot(
                image: img,
                displayFrame: displayFrame,
                capturedWindowsBefore: [winBefore],
                capturedWindowsAfter: { [winBefore] },
                accessibilityTrusted: false,
                inspector: StubInspector(result: .success([]))
            )
        ) { error in
            XCTAssertEqual(error as? MaskingError, .accessibilityUnavailable)
        }

        XCTAssertThrowsError(
            try maskCapturedScreenshot(
                image: img,
                displayFrame: displayFrame,
                capturedWindowsBefore: [winBefore],
                capturedWindowsAfter: { [winBefore] },
                accessibilityTrusted: true,
                inspector: StubInspector(result: .failure(.incompleteInspection("AX error")))
            )
        ) { error in
            XCTAssertEqual(error as? MaskingError, .incompleteInspection("AX error"))
        }

        XCTAssertThrowsError(
            try maskCapturedScreenshot(
                image: img,
                displayFrame: displayFrame,
                capturedWindowsBefore: [winBefore],
                capturedWindowsAfter: { [winMoved] },
                accessibilityTrusted: true,
                inspector: StubInspector(result: .success([]))
            )
        ) { error in
            XCTAssertEqual(error as? MaskingError, .windowsChanged)
        }
    }
}
