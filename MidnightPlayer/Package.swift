// swift-tools-version:5.9
// Only the platform-independent timing core lives in this package, so it can be
// unit-tested with `swift test` (macOS or Linux). The tvOS app itself is built
// from project.yml (XcodeGen) and compiles these same files directly.
import PackageDescription

let package = Package(
    name: "MidnightCore",
    targets: [
        .target(name: "MidnightCore", path: "Sources/Core"),
        .testTarget(name: "MidnightCoreTests", dependencies: ["MidnightCore"], path: "Tests/MidnightCoreTests"),
    ]
)
