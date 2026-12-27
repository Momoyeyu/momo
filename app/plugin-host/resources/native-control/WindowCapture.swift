import AppKit
import CoreGraphics
import CoreMedia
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

// Follow an admitted input only. Stop after the first response, even if the
// application animates indefinitely.
struct ChangeWait {
    let started: UInt64
    private(set) var attempts = 0

    func remaining(at now: UInt64) -> UInt64 {
        guard now >= started, now - started < 280_000_000 else { return 0 }
        return 280_000_000 - (now - started)
    }

    mutating func retry(unchanged: Bool, now: UInt64) -> Bool {
        guard unchanged, remaining(at: now) > 0, attempts < 2 else { return false }
        attempts += 1
        return true
    }
}

// One serial consumer. The stream callback only replaces the pending value.
// SCStream's displayTime is mach_absolute_time, not nanoseconds or wall time.
final class FreshWindowFrames<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var latest: Value?
    private var stamp: UInt64 = 0
    private var stopped = false
    private var sleeper: Task<Void, Never>?

    func offer(_ value: Value, status: SCFrameStatus, displayed: UInt64, now: UInt64) {
        if status == .blank || status == .suspended || status == .stopped { stop(); return }
        guard status == .complete, displayed <= now else { return }
        lock.withLock {
            guard !stopped, displayed > stamp else { return }
            latest = value
            stamp = displayed
            sleeper?.cancel()
        }
    }

    func next(after boundary: UInt64, timeout: UInt64) async throws -> Value? {
        let timer = Task<Void, Never> { try? await Task.sleep(nanoseconds: timeout) }
        let ready = lock.withLock {
            if stopped || (stamp > boundary && latest != nil) { return true }
            latest = nil
            stamp = max(stamp, boundary) // a queued pre-action callback may arrive during the wait
            sleeper = timer
            return false
        }
        if ready { timer.cancel() }
        await withTaskCancellationHandler(operation: { await timer.value }, onCancel: { timer.cancel() })
        return try lock.withLock {
            sleeper = nil
            defer { latest = nil }
            guard !stopped, !Task.isCancelled else { throw CancellationError() }
            return stamp > boundary ? latest : nil
        }
    }

    var active: Bool { lock.withLock { !stopped } }

    func stop() {
        lock.withLock {
            stopped = true
            latest = nil
            sleeper?.cancel()
        }
    }
}

// Only the host's post-input readback can request this short wait. A
// notification wakes the existing screenshot path; it never proves a change.
@available(macOS 14.2, *)
final class WindowChangeFeed: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    let frames = FreshWindowFrames<UInt64>()
    private let lock = NSLock()
    private var capture: SCStream?
    private var starting = true

    @MainActor
    static func start(_ source: WindowCapture, until deadline: DispatchTime) -> WindowChangeFeed? {
        guard deadline > .now() else { return nil }
        let feed = WindowChangeFeed()
        let scale = min(1, 512.0 / Double(max(source.config.width, source.config.height)))
        let config = WindowCapture.configuration(
            width: max(2, Int(Double(source.config.width) * scale)),
            height: max(2, Int(Double(source.config.height) * scale)))
        config.minimumFrameInterval = CMTime(value: 1, timescale: 30)
        config.queueDepth = 3
        let stream = SCStream(filter: source.filter, configuration: config, delegate: feed)
        let queue = DispatchQueue(label: "momo.window.changes", qos: .userInitiated)
        do { try stream.addStreamOutput(feed, type: .screen, sampleHandlerQueue: queue) }
        catch { return nil }
        guard deadline > .now() else { return nil }
        feed.lock.withLock { feed.capture = stream }
        stream.startCapture { error in
            feed.lock.withLock { feed.starting = false }
            // A stop issued while starting may arrive before the system has
            // opened the stream. Reconfirm on a late start completion.
            if error != nil || !feed.frames.active { feed.stop() }
        }
        DispatchQueue.global().asyncAfter(deadline: deadline) { [weak feed] in
            feed?.stop()
        }
        return feed
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sample.isValid,
            let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]])?.first,
            let raw = info[.status] as? Int, let status = SCFrameStatus(rawValue: raw)
        else { return }
        let tick = (info[.displayTime] as? NSNumber)?.uint64Value ?? 0
        frames.offer(tick, status: status, displayed: tick, now: mach_absolute_time())
        if !frames.active { stop() }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) { stop() }

    func stop() {
        frames.stop()
        let stream = lock.withLock {
            defer { if !starting { capture = nil } }
            return capture
        }
        stream?.stopCapture(completionHandler: nil)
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
        return WindowCapture(filter: filter, config: configuration(width: width, height: height))
    }

    @available(macOS 14.2, *)
    static func configuration(width: Int, height: Int) -> SCStreamConfiguration {
        let config = SCStreamConfiguration()
        config.width = width
        config.height = height
        config.includeChildWindows = false
        config.ignoreShadowsSingleWindow = true
        config.ignoreGlobalClipSingleWindow = true
        config.showsCursor = false
        config.capturesAudio = false
        return config
    }

    @available(macOS 14.2, *)
    @MainActor
    func image() async throws -> CGImage {
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard image.width == config.width, image.height == config.height else { fail("CAPTURE_FAILED") }
        return image
    }
}
