import AppKit
import CoreGraphics
import CoreMedia
import CoreVideo
import ScreenCaptureKit
import VideoToolbox

// Scoped to one --window-reads process. Cache only how to address the
// window, never its pixels, permission, input evidence or lookup results.
struct WindowSourceKey: Equatable {
    let window: Int
    let pid: Int
    let bundle: String
    let geometry: String

    func uncovered(_ bounds: CGRect, above: [[String: Any]]) -> Bool {
        for row in above {
            guard let layer = row[kCGWindowLayer as String] as? Int else { return false }
            // The floating pet and transient indicators never take focus.
            if layer != 0 { continue }
            guard let owner = row[kCGWindowOwnerPID as String] as? Int, owner != pid,
                let box = row[kCGWindowBounds as String] as? NSDictionary,
                let other = CGRect(dictionaryRepresentation: box), !other.isEmpty,
                other.minX.isFinite, other.minY.isFinite, other.maxX.isFinite, other.maxY.isFinite,
                !other.intersects(bounds)
            else { return false }
        }
        return true
    }
}

// A live read must arrive on the scoped, serial read channel. The host sets
// the absolute expiry before writing to the pipe. Enforce both clocks so a
// delayed read, clock correction or sleep cannot silently refresh a lease.
struct WindowLease {
    let deadline: DispatchTime
    let waitMs: Int?
    private let received: DispatchTime
    private let issued: Int64
    private let until: Int64

    private static var milliseconds: Int64 { Int64((Date().timeIntervalSince1970 * 1000).rounded(.up)) }

    init?(_ input: [String: Any], now: Int64 = milliseconds, received: DispatchTime = .now()) {
        guard input["action"] as? String == "observe", input["purpose"] == nil, input["inputLease"] == nil,
            (input["sequence"] as? Int ?? 0) > 0, let view = input["view"] as? String,
            ["window", "overview", "changes", "region"].contains(view),
            let enabled = input["liveWindow"] as? NSNumber,
            CFGetTypeID(enabled) == CFBooleanGetTypeID(), enabled.boolValue,
            let until = input["liveUntil"] as? Int64, now > 0, until > now, until - now <= 2000
        else { return nil }
        if input["waitMs"] != nil {
            guard view == "changes", let base = input["previous"] as? [String: Any], !base.isEmpty,
                  let ms = input["waitMs"] as? Int, (50...1000).contains(ms)
            else { return nil }
            waitMs = ms
        } else {
            waitMs = nil
        }
        issued = now
        self.until = until
        self.received = received
        deadline = received + .milliseconds(Int(until - now))
    }

    func isActive(at instant: DispatchTime = .now(), now: Int64 = milliseconds) -> Bool {
        now >= issued && now < until && instant >= received && instant < deadline
    }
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

// Normal input readback is brief. A live change request can wait a little
// longer for an event, bounded by its original lease. No periodic model calls.
struct ChangeWait {
    let started: UInt64
    private let limit: UInt64
    private let explicit: Bool
    private(set) var attempts = 0

    init(started: UInt64, lease: WindowLease? = nil) {
        self.started = started
        if let lease, let ms = lease.waitMs {
            explicit = true
            let expiry = lease.deadline.uptimeNanoseconds
            let available = expiry > started ? expiry - started : 0
            // Reserve time to verify identity, normalize and return the last
            // observation. A slow frame never extends the live session.
            limit = min(UInt64(ms) * 1_000_000, available > 150_000_000 ? available - 150_000_000 : 0)
        } else {
            explicit = false
            limit = 280_000_000
        }
    }

    func remaining(at now: UInt64) -> UInt64 {
        guard now >= started, now - started < limit else { return 0 }
        return limit - (now - started)
    }

    func delay(at now: UInt64) -> UInt64 {
        let left = remaining(at: now)
        return explicit ? left : min(left, 40_000_000)
    }

    mutating func retry(unchanged: Bool, now: UInt64) -> Bool {
        guard unchanged, remaining(at: now) > 0, attempts < (explicit ? 8 : 2) else { return false }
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
    private var lost = false
    private var paused = false
    private var sleeper: Task<Void, Never>?

    func offer(_ value: Value, status: SCFrameStatus, displayed: UInt64, now: UInt64) {
        if status == .blank || status == .suspended || status == .stopped { stop(interrupted: true); return }
        guard status == .complete, displayed <= now else { return }
        lock.withLock {
            guard !stopped, !paused, displayed > stamp else { return }
            latest = value
            stamp = displayed
            sleeper?.cancel()
        }
    }

    func next(after boundary: UInt64, timeout: UInt64) async throws -> Value? {
        let timer = Task<Void, Never> { try? await Task.sleep(nanoseconds: timeout) }
        let ready = lock.withLock {
            if paused || stopped || (stamp > boundary && latest != nil) { return true }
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
            guard !stopped, !paused, !Task.isCancelled else { throw CancellationError() }
            return stamp > boundary ? latest : nil
        }
    }

    var active: Bool { lock.withLock { !stopped } }
    var interrupted: Bool { lock.withLock { lost } }

    // No pixels are held between read requests. A stopped feed cannot resume.
    func pause() {
        lock.withLock {
            paused = true
            latest = nil
            sleeper?.cancel()
        }
    }

    func resume() { lock.withLock { paused = false } }

    func stop(interrupted: Bool = false) {
        lock.withLock {
            // An explicit close may itself produce a stopped callback. Keep
            // the first cause even if the expiry timer and the OS race.
            if !stopped { lost = interrupted }
            stopped = true
            latest = nil
            sleeper?.cancel()
        }
    }
}

// Without an explicit live lease a post-input readback can only receive a
// notification to take a new screenshot. It is not evidence of a change.
enum WindowSample {
    case notification
    case pixels(CVPixelBuffer)
}

protocol WindowFeed: AnyObject {
    var active: Bool { get }
    var interrupted: Bool { get }
    func renew(_ lease: WindowLease) -> Bool
    func stop()
}

final class WindowChangeFeed: NSObject, SCStreamOutput, SCStreamDelegate, WindowFeed, @unchecked Sendable {
    let frames = FreshWindowFrames<WindowSample>()
    var active: Bool { frames.active }
    var interrupted: Bool { frames.interrupted }
    private let live: Bool
    private let lock = NSLock()
    private var capture: SCStream?
    private var starting = true
    private var expires: DispatchTime

    private init(live: Bool, expires: DispatchTime) {
        self.live = live
        self.expires = expires
    }

    @available(macOS 14.2, *)
    @MainActor
    static func start(_ source: WindowCapture, until deadline: DispatchTime, live: Bool = false) -> WindowChangeFeed? {
        guard deadline > .now() else { return nil }
        let feed = WindowChangeFeed(live: live, expires: deadline)
        let scale = live ? 1 : min(1, 512.0 / Double(max(source.config.width, source.config.height)))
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
            if error != nil { feed.frames.stop(interrupted: true) }
            if !feed.frames.active { feed.stop() }
        }
        feed.scheduleStop(at: deadline)
        return feed
    }

    // A watchdog outside the main actor can cut off capture even if a bitmap
    // conversion stalls. Only a new host-approved read can extend the deadline.
    private func scheduleStop(at deadline: DispatchTime) {
        DispatchQueue.global().asyncAfter(deadline: deadline) { [weak self] in
            guard let self, self.lock.withLock({ self.expires <= .now() }) else { return }
            self.stop()
        }
    }

    func renew(_ lease: WindowLease) -> Bool {
        guard lock.withLock({
            guard live, capture != nil, frames.active, expires > .now(), lease.isActive() else { return false }
            expires = lease.deadline
            return true
        }) else { return false }
        frames.resume()
        scheduleStop(at: lease.deadline)
        return true
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sample.isValid,
            let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false)
                as? [[SCStreamFrameInfo: Any]])?.first,
            let raw = info[.status] as? Int, let status = SCFrameStatus(rawValue: raw)
        else { return }
        let tick = (info[.displayTime] as? NSNumber)?.uint64Value ?? 0
        let sampleValue: WindowSample
        if live, status == .complete {
            guard let image = sample.imageBuffer else { return }
            sampleValue = .pixels(image)
        } else {
            sampleValue = .notification
        }
        frames.offer(sampleValue, status: status, displayed: tick, now: mach_absolute_time())
        if !frames.active { stop() }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        frames.stop(interrupted: true)
        stop()
    }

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
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.colorSpaceName = CGColorSpace.sRGB
        config.includeChildWindows = false
        config.ignoreShadowsSingleWindow = true
        config.ignoreGlobalClipSingleWindow = true
        config.showsCursor = false
        config.capturesAudio = false
        return config
    }

    // Stream and one-shot observations, including the independent verifier
    // just before a click, must use the same pixel representation. Never
    // normalize away a difference in alpha, colour profile or orientation.
    static func bitmap(_ pixel: CVPixelBuffer, width: Int, height: Int) -> CGImage? {
        guard CVPixelBufferGetWidth(pixel) == width, CVPixelBufferGetHeight(pixel) == height,
            CVPixelBufferGetPixelFormatType(pixel) == kCVPixelFormatType_32BGRA
        else { return nil }
        var image: CGImage?
        guard VTCreateCGImageFromCVPixelBuffer(pixel, options: nil, imageOut: &image) == noErr,
            let image, image.width == width, image.height == height, image.bitsPerPixel == 32
        else { return nil }
        return image
    }

    @available(macOS 14.2, *)
    @MainActor
    func image(_ sample: WindowSample? = nil) async throws -> CGImage {
        if case .pixels(let pixel) = sample {
            guard let image = Self.bitmap(pixel, width: config.width, height: config.height)
            else { fail("CAPTURE_FAILED") }
            return image
        }
        let shot = try await SCScreenshotManager.captureSampleBuffer(contentFilter: filter, configuration: config)
        guard shot.isValid, let pixel = shot.imageBuffer,
            let image = Self.bitmap(pixel, width: config.width, height: config.height)
        else { fail("CAPTURE_FAILED") }
        return image
    }
}

// The host closes this channel on handoff, revoke and task completion. An
// idle lease may expire normally. A stopped or obscured stream, however,
// cannot silently reopen under the same authorization.
enum WindowReadError: String, Error {
    case revoked = "REVOKED"
    case moved = "TARGET_MOVED"
}

@MainActor
final class WindowReadSession<Feed: WindowFeed> {
    let sources = WindowSourceCache<WindowCapture>()
    private var live: (key: WindowSourceKey, lease: WindowLease, feed: Feed, approved: @MainActor () -> Bool)?
    private var monitor: Task<Void, Never>?
    private var interrupted = false
    private let onInterruption: @MainActor () -> Void

    init(onInterruption: @escaping @MainActor () -> Void = {}) {
        self.onInterruption = onInterruption
    }

    func stop() {
        monitor?.cancel()
        monitor = nil
        live?.feed.stop()
        if live?.feed.interrupted == true { interrupted = true }
        live = nil
    }

    func revalidate(at instant: DispatchTime = .now()) {
        guard let live else { return }
        defer { if interrupted { onInterruption() } }
        guard live.lease.isActive(at: instant) else { stop(); return }
        if !live.feed.active || !live.approved() {
            interrupted = true
            stop()
        }
    }

    // Check the most recent live read before the host dispatches an action
    // to another process. This does not read pixels, renew or reopen a feed.
    func confirm() throws {
        revalidate()
        if interrupted { throw WindowReadError.revoked }
    }

    func follow(_ key: WindowSourceKey, lease: WindowLease, approved: @escaping @MainActor () -> Bool,
                start: () -> Feed?) throws -> Feed? {
        // The next request can beat the periodic guard. Check the previous
        // input counters before replacing them with the new observation.
        revalidate()
        guard !interrupted, lease.isActive(), approved() else { stop(); throw WindowReadError.revoked }
        let feed: Feed
        if let live, live.lease.isActive() {
            guard live.key == key else { stop(); throw WindowReadError.moved }
            guard live.feed.renew(lease) else { stop(); throw WindowReadError.revoked }
            feed = live.feed
            monitor?.cancel()
        } else {
            stop()
            guard !interrupted else { throw WindowReadError.revoked }
            guard let opened = start() else { return nil }
            feed = opened
        }
        live = (key, lease, feed, approved)
        monitor = Task { [weak self, weak feed] in
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: 50_000_000) } catch { return }
                guard !Task.isCancelled, let self, let feed, self.live?.feed === feed else { return }
                self.revalidate()
            }
        }
        return feed
    }
}
