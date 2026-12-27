import AppKit
import CoreGraphics
import ScreenCaptureKit

// Scoped to one --window-reads process. Cache only how to address the
// window, never its pixels, permission, input evidence or lookup results.
struct WindowSourceKey: Equatable {
    let window: Int
    let pid: Int
    let bundle: String
    let geometry: String
}

@MainActor
final class WindowSourceCache<Source> {
    private var cached: (key: WindowSourceKey, opened: UInt64, source: Source)?

    func invalidate() { cached = nil }

    func source(for key: WindowSourceKey?, at now: UInt64,
                open: () async throws -> Source) async rethrows -> Source {
        if let key, let cached, cached.key == key, now >= cached.opened,
            now - cached.opened < 2_000_000_000 {
            return cached.source
        }
        invalidate()
        let source = try await open()
        if let key { cached = (key, now, source) }
        return source
    }
}

// Follow an admitted input only. This never schedules a background stream.
// Stop once we see a response, even if an app is animating indefinitely.
struct ChangeWait {
    let started: UInt64
    private(set) var attempts = 0

    mutating func retry(unchanged: Bool, now: UInt64) -> Bool {
        guard unchanged, now >= started, now - started < 280_000_000, attempts < 2 else { return false }
        attempts += 1
        return true
    }
}

func captureSize(_ bounds: CGRect, scale: CGFloat) -> (Int, Int)? {
    let width = (bounds.width * scale).rounded(), height = (bounds.height * scale).rounded()
    guard scale.isFinite, scale >= 1, width >= 2, height >= 2,
          width <= 16384, height <= 16384, width * height <= 20_000_000 else { return nil }
    return (Int(width), Int(height))
}

// No temporary full-size PNG is needed for an overview, OCR hit or delta.
// Never substitute a display capture if a selected window cannot be resolved.
struct WindowCapture {
    let filter: SCContentFilter
    let config: SCStreamConfiguration

    @available(macOS 14.2, *)
    @MainActor
    static func open(id: Int, pid: pid_t, bundle: String, bounds: CGRect) async throws -> WindowCapture {
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard let selected = content.windows.first(where: {
            $0.windowID == CGWindowID(id) && $0.owningApplication?.processID == pid &&
            $0.owningApplication?.bundleIdentifier == bundle && $0.isOnScreen && $0.windowLayer == 0
        }) else { fail("TARGET_GONE") }
        guard selected.frame == bounds else { fail("TARGET_MOVED") }
        let filter = SCContentFilter(desktopIndependentWindow: selected)
        guard let (width, height) = captureSize(bounds, scale: CGFloat(filter.pointPixelScale)) else {
            fail("CAPTURE_FAILED")
        }
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.includeChildWindows = false
        config.ignoreShadowsSingleWindow = true
        config.ignoreGlobalClipSingleWindow = true
        config.showsCursor = false
        return WindowCapture(filter: filter, config: config)
    }

    @available(macOS 14.2, *)
    @MainActor
    func image() async throws -> CGImage {
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard image.width == config.width, image.height == config.height else { fail("CAPTURE_FAILED") }
        return image
    }
}
