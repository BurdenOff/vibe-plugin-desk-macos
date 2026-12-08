// swift-tools-version:5.9
// The macOS desk helper (BOFF-16565, BOFF-17995, BOFF-18783). Built on macOS only:
//   bash scripts/build-helper.sh   ->  "bin/VibeControls Desk Helper.app" (universal)
import PackageDescription

let package = Package(
    name: "DeskHelper",
    platforms: [.macOS(.v14)],
    targets: [
        .target(
            name: "DeskHelperCore",
            path: "Sources/DeskHelperCore",
            linkerSettings: [
                .linkedFramework("CoreGraphics"),
                .linkedFramework("Foundation"),
            ]
        ),
        .executableTarget(
            name: "DeskHelper",
            dependencies: ["DeskHelperCore"],
            path: "Sources/DeskHelper",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("Carbon"),
                .linkedFramework("ScreenCaptureKit"),
            ]
        ),
        .testTarget(
            name: "DeskHelperTests",
            dependencies: ["DeskHelperCore"],
            path: "Tests/DeskHelperTests"
        ),
    ]
)
