// swift-tools-version:5.9
// The macOS desk helper (BOFF-16565). Built on macOS only:
//   bash scripts/build-helper.sh   ->  bin/vibe-desk-macos-helper (universal)
import PackageDescription

let package = Package(
    name: "DeskHelper",
    platforms: [.macOS(.v14)],
    targets: [
        .executableTarget(
            name: "DeskHelper",
            path: "Sources/DeskHelper",
            linkerSettings: [
                .linkedFramework("AppKit"),
                .linkedFramework("ApplicationServices"),
                .linkedFramework("ScreenCaptureKit"),
            ]
        )
    ]
)
