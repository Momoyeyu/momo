import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

const macOS = {skip: process.platform !== 'darwin', timeout: 90000};

function fixture(t, filename, code) {
  const root = mkdtempSync(join(tmpdir(), 'momo-window-frames-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const sdk = process.env.SDKROOT ||
    join(execFileSync('xcode-select', ['-p'], {encoding:'utf8'}).trim(), 'SDKs', 'MacOSX.sdk');
  const source = fileURLToPath(new URL('../resources/native-control/WindowCapture.swift', import.meta.url));
  const driver = join(root, filename);
  const binary = join(root, 'frames');
  writeFileSync(driver, code);
  execFileSync('swiftc', [...(existsSync(sdk) ? ['-sdk', sdk] : []), '-target', process.arch === 'arm64' ?
    'arm64-apple-macos14.0' : 'x86_64-apple-macos14.0', source, driver, '-o', binary],
    {timeout:60000, cwd:root});
  assert.equal(execFileSync(binary, [], {encoding:'utf8', timeout:10000, cwd:root}).trim(), 'PASS');
}

test('Swift window reads reuse a filter, never a frame or an expired grant', macOS, t => {
  // Use identifiers instead of SCWindows. Never request screen access or call a capture API.
  fixture(t, 'fixture.swift', String.raw`
import Foundation
import ScreenCaptureKit
import CoreVideo
func fail(_ reason: String) -> Never { fatalError(reason) }

final class FakeFeed: WindowFeed {
    var active = true
    var interrupted = false
    var eligible = true
    var renewals = 0
    func renew(_ lease: WindowLease) -> Bool {
        renewals += 1
        return active && lease.isActive()
    }
    func stop() { active = false }
}

@main struct Fixture {
    @MainActor static func main() async throws {
        let cache = WindowSourceCache<Int>()
        let key = WindowSourceKey(window: 1, pid: 2, bundle: "test.app", geometry: "display-1")
        let bounds = CGRect(x: -100, y: 0, width: 200, height: 100)
        func row(_ layer: Int, _ pid: Int, _ left: CGFloat) -> [String: Any] {
            [kCGWindowLayer as String:layer, kCGWindowOwnerPID as String:pid,
             kCGWindowBounds as String:CGRect(x:left, y:0, width:80, height:40).dictionaryRepresentation]
        }
        for layer in [0, 3, 26] {
            for owner in [2, 7] {
                for left: CGFloat in [-190, -100, 0, 99, 100, 110] {
                    let allowed = layer != 0 || (owner != 2 && (left == -190 || left >= 100))
                    precondition(key.uncovered(bounds, above:[row(layer, owner, left)]) == allowed)
                }
            }
        }
        precondition(key.uncovered(bounds, above:[]))
        precondition(!key.uncovered(bounds, above:[[:]]))
        precondition(!key.uncovered(bounds, above:[row(3, 7, 0), row(0, 7, 0)]))
        var opens = 0
        func acquire(_ scope: WindowSourceKey?, _ now: UInt64) async -> Int {
            await cache.source(for: scope, at: now) { opens += 1; return opens }
        }
        func check(_ count: Int, _ scope: WindowSourceKey?, _ now: UInt64) async {
            let value = await acquire(scope, now)
            precondition(value == count && opens == count)
        }
        await check(1, key, 500)
        await check(1, key, 2_000_000_499)
        await check(2, key, 2_000_000_500) // no sliding extension
        await check(3, key, 499)          // clock reversed
        await check(4, nil, 600)          // background, hidden, protected or occluded
        await check(5, key, 700)
        cache.invalidate()                // status or named-control read
        await check(6, key, 701)
        for other in [
            WindowSourceKey(window: 3, pid: 2, bundle: "test.app", geometry: "display-1"),
            WindowSourceKey(window: 1, pid: 3, bundle: "test.app", geometry: "display-1"),
            WindowSourceKey(window: 1, pid: 2, bundle: "other.app", geometry: "display-1"),
            WindowSourceKey(window: 1, pid: 2, bundle: "test.app", geometry: "display-2"),
        ] {
            await check(opens + 1, other, 800)
            await check(opens + 1, key, 801)
        }
        struct Denied: Error {}
        do {
            _ = try await cache.source(for: nil, at: 802) { throw Denied() }
            fatalError("a failed lookup returned a cached filter")
        } catch is Denied {}
        await check(15, key, 803)
        if #available(macOS 14.2, *) {
            let config = WindowCapture.configuration(width: 1600, height: 1000)
            precondition(!config.capturesAudio && !config.showsCursor && !config.includeChildWindows)
            precondition(config.ignoreShadowsSingleWindow && config.ignoreGlobalClipSingleWindow)
            precondition(config.width == 1600 && config.height == 1000)
            precondition(config.pixelFormat == kCVPixelFormatType_32BGRA)
            precondition(config.colorSpaceName == CGColorSpace.sRGB)
        }
        let now: Int64 = 1800000000000
        let origin = DispatchTime(uptimeNanoseconds: 5_000_000)
        func grant(_ view: String, _ remaining: Int64, _ extra: [String: Any] = [:]) -> WindowLease? {
            var wire: [String: Any] = ["sequence": 1, "action": "observe", "view": view,
                                      "liveWindow": true, "liveUntil": now + remaining]
            wire.merge(extra) { _, new in new }
            let object = try! JSONSerialization.jsonObject(with: JSONSerialization.data(withJSONObject: wire))
            return WindowLease(object as! [String: Any], now: now, received: origin)
        }
        for name in ["window","overview","changes","region","status","locate","control","screen",""] {
            for duration: Int64 in [-1,0,1,20,1999,2000,2001,20000] {
                let expected = ["window","overview","changes","region"].contains(name)
                    && duration > 0 && duration <= 2000
                precondition((grant(name, duration) != nil) == expected)
            }
        }
        for extra: [String: Any] in [
            ["sequence": 0], ["action": "click"], ["purpose":"minecraft"], ["inputLease":true],
            ["liveWindow":1], ["liveWindow":false], ["liveWindow":"true"], ["liveUntil": "1800000001000"],
            ["liveUntil":1.5], ["liveUntil":NSNull()], ["liveUntil":Int64.max],
        ] { precondition(grant("window", 1, extra) == nil) }
        let lease = grant("window", 1200)!
        let base = ["previous": ["w": 640]]
        for duration in [49, 50, 750, 1000, 1001] {
            var settings: [String: Any] = base
            settings["waitMs"] = duration
            let window = grant("changes", 1900, settings)
            precondition((window != nil) == (50...1000).contains(duration))
            precondition(grant("window", 1900, settings) == nil)
            if let window {
                var wait = ChangeWait(started: origin.uptimeNanoseconds, lease: window)
                precondition(wait.delay(at: origin.uptimeNanoseconds) == UInt64(duration) * 1_000_000)
                precondition(!wait.retry(unchanged: false, now: origin.uptimeNanoseconds))
                for _ in 0..<8 { precondition(wait.retry(unchanged: true, now: origin.uptimeNanoseconds)) }
                precondition(!wait.retry(unchanged: true, now: origin.uptimeNanoseconds))
            }
        }
        precondition(grant("changes", 2000, ["waitMs": 500]) == nil)
        let short = grant("changes", 210, ["waitMs": 900, "previous": ["w": 640]])!
        let budget = ChangeWait(started: origin.uptimeNanoseconds, lease: short)
        precondition(budget.delay(at: origin.uptimeNanoseconds) == 60_000_000)
        precondition(budget.remaining(at: origin.uptimeNanoseconds + 60_000_000) == 0)
        precondition(budget.remaining(at: origin.uptimeNanoseconds - 1) == 0)
        precondition(lease.isActive(at: origin + .milliseconds(1199), now: now + 1199))
        precondition(!lease.isActive(at: origin + .milliseconds(1200), now: now))
        precondition(!lease.isActive(at: origin - .milliseconds(1), now: now))
        precondition(!lease.isActive(at: origin, now: now + 1200))
        precondition(!lease.isActive(at: origin, now: now - 1))
        func currentLease() -> WindowLease {
            WindowLease(["sequence":1, "action":"observe", "view":"overview", "liveWindow":true,
                         "liveUntil":Int64(Date().timeIntervalSince1970 * 1000) + 2000])!
        }
        let reader = WindowReadSession<FakeFeed>()
        let session = FakeFeed()
        let opened = try reader.follow(key, lease: currentLease(), approved: { session.eligible }) { session }
        let renewed = try reader.follow(key, lease: currentLease(), approved: { session.eligible }) {
            fatalError("opening another stream on renewal")
        }
        precondition(opened === renewed && renewed === session && session.renewals == 1)
        session.eligible = false
        reader.revalidate()
        precondition(!session.active)
        do {
            _ = try reader.follow(key, lease: currentLease(), approved: { true }) { FakeFeed() }
            fatalError("reopened a revoked live window")
        } catch WindowReadError.revoked {}
        let moved = WindowReadSession<FakeFeed>()
        let same = try moved.follow(key, lease: currentLease(), approved: { true }) { FakeFeed() }
        let other = WindowSourceKey(window: 1, pid: 2, bundle: "test.app", geometry: "moved")
        do {
            _ = try moved.follow(other, lease: currentLease(), approved: { true }) { FakeFeed() }
            fatalError("reused after move")
        } catch WindowReadError.moved {}
        precondition(same?.active == false)
        let closed = WindowReadSession<FakeFeed>()
        let before = try closed.follow(key, lease: currentLease(), approved: { true }) { FakeFeed() }
        closed.stop()
        precondition(before?.active == false)
        // The OS event can arrive just before the deadline and the next
        // authorization check just after it. Only a clean expiry may reopen.
        for systemStop in [false, true] {
            var losses = 0
            let overlap = WindowReadSession<FakeFeed> { losses += 1 }
            let first = currentLease()
            let feed = try overlap.follow(key, lease: first, approved: { true }) { FakeFeed() }!
            feed.interrupted = systemStop
            feed.stop()
            overlap.revalidate(at: first.deadline)
            overlap.revalidate(at: first.deadline)
            precondition(losses == (systemStop ? 1 : 0))
            do {
                try overlap.confirm()
                precondition(!systemStop)
            } catch WindowReadError.revoked { precondition(systemStop) }
            do {
                _ = try overlap.follow(key, lease: currentLease(), approved: { true }) { FakeFeed() }
                if systemStop { print("REOPENED_AFTER_STOP"); exit(2) }
                overlap.stop()
            } catch WindowReadError.revoked { precondition(systemStop) }
        }
        let raced = WindowReadSession<FakeFeed>()
        let stale = FakeFeed()
        _ = try raced.follow(key, lease: currentLease(), approved: { stale.eligible }) { stale }
        stale.eligible = false
        do {
            try raced.confirm()
            fatalError("input confirmed while focus was lost")
        } catch WindowReadError.revoked {}
        do {
            _ = try raced.follow(key, lease: currentLease(), approved: { true }) { FakeFeed() }
            fatalError("re-armed after takeover before the periodic check")
        } catch WindowReadError.revoked {}
        precondition(!stale.active && stale.renewals == 0)
        let denied = WindowReadSession<FakeFeed>()
        do {
            _ = try denied.follow(key, lease: currentLease(), approved: { false }) {
                fatalError("started without a fresh grant")
            }
            fatalError("stale grant passed")
        } catch WindowReadError.revoked {}
        let wait = ChangeWait(started: 42)
        precondition(wait.remaining(at: 41) == 0)
        precondition(wait.remaining(at: 42) == 280_000_000)
        precondition(wait.remaining(at: 280_000_041) == 1)
        precondition(wait.remaining(at: 280_000_042) == 0)
        let frames = FreshWindowFrames<Int>()
        for status: SCFrameStatus in [.idle, .started] {
            frames.offer(1, status: status, displayed: 20, now: 20)
        }
        frames.offer(2, status: .complete, displayed: 21, now: 20) // future
        let missing = try await frames.next(after: 1, timeout: 0)
        precondition(missing == nil)
        for n in 1...10000 {
            frames.offer(n, status: .complete, displayed: UInt64(n), now: 11000)
        }
        frames.offer(-1, status: .complete, displayed: 9999, now: 11000)
        let newest = try await frames.next(after: 20, timeout: 100_000_000)
        precondition(newest == 10000)
        frames.offer(-2, status: .complete, displayed: 10000, now: 11000)
        let replay = try await frames.next(after: 9999, timeout: 0)
        precondition(replay == nil)
        frames.offer(-3, status: .complete, displayed: 10001, now: 11000)
        let beforeInput = try await frames.next(after: 10001, timeout: 0)
        precondition(beforeInput == nil)
        async let pending = frames.next(after: 10003, timeout: 1_000_000_000)
        try await Task.sleep(nanoseconds: 1_000_000)
        frames.offer(-4, status: .complete, displayed: 10002, now: 11000) // queued before action
        try await Task.sleep(nanoseconds: 1_000_000)
        frames.offer(3, status: .complete, displayed: 10005, now: 11000)
        let changed = try await pending
        precondition(changed == 3)
        frames.offer(8, status: .complete, displayed: 10006, now: 11000)
        frames.pause()
        frames.offer(9, status: .complete, displayed: 10007, now: 11000)
        frames.resume()
        let carried = try await frames.next(after: 10005, timeout: 0)
        precondition(carried == nil)
        frames.offer(10, status: .complete, displayed: 10008, now: 11000)
        let current = try await frames.next(after: 10007, timeout: 0)
        precondition(current == 10)
        for status: SCFrameStatus in [.blank, .suspended, .stopped] {
            let interrupted = FreshWindowFrames<Int>()
            interrupted.offer(1, status: .complete, displayed: 2, now: 3)
            interrupted.offer(1, status: status, displayed: 3, now: 4)
            interrupted.stop()
            precondition(interrupted.interrupted)
            interrupted.offer(1, status: .complete, displayed: 4, now: 5)
            do {
                _ = try await interrupted.next(after: 1, timeout: 0)
                fatalError("received a frame after interruption")
            } catch is CancellationError {}
        }
        async let waiting = frames.next(after: 10006, timeout: 10_000_000_000)
        try await Task.sleep(nanoseconds: 1_000_000)
        frames.stop()
        frames.offer(1, status: .stopped, displayed: 10009, now: 11000)
        precondition(!frames.interrupted)
        do {
            _ = try await waiting
            fatalError("stop must wake a pending read and retire it")
        } catch is CancellationError {}
        print("PASS")
    }
}
`);
});

test('synthetic stream and pointer snapshots compare native BGRA pixels before cropping', macOS, t => {
  const source = readFileSync(new URL('../resources/native-control/main.swift', import.meta.url), 'utf8');
  const end = source.indexOf('// Ordinary callers use EOF framing');
  assert.ok(end > 0);
  fixture(t, 'main.swift', source.slice(0, end) + String.raw`
import CoreVideo
let width = 257, height = 259
func buffer(_ alignment: Int, padding: UInt8, edit: (Int, Int, Int)? = nil,
            space: CFString = CGColorSpace.sRGB, format: OSType = kCVPixelFormatType_32BGRA) -> CVPixelBuffer {
    var raw: CVPixelBuffer?
    let attributes = [kCVPixelBufferBytesPerRowAlignmentKey: alignment] as CFDictionary
    precondition(CVPixelBufferCreate(nil, width, height, format, attributes, &raw) == kCVReturnSuccess)
    let data = raw!
    CVBufferSetAttachment(data, kCVImageBufferCGColorSpaceKey, CGColorSpace(name: space)!, .shouldPropagate)
    precondition(CVPixelBufferLockBaseAddress(data, []) == kCVReturnSuccess)
    defer { CVPixelBufferUnlockBaseAddress(data, []) }
    let stride = CVPixelBufferGetBytesPerRow(data)
    let bytes = CVPixelBufferGetBaseAddress(data)!
    let base = bytes.assumingMemoryBound(to: UInt8.self)
    base.initialize(repeating: padding, count: stride * height)
    for row in 0..<height {
        let p = bytes.advanced(by: row * stride).assumingMemoryBound(to: UInt32.self)
        p.initialize(repeating: 0xf02c4600 | UInt32(row % 117), count: width)
        p[0] = 0xefab3751
        p[width-1] = 0xeda68d11
    }
    if let (x,y,channel) = edit { base[y * stride + x * 4 + channel] ^= 1 }
    return data
}
func convert(_ pixel: CVPixelBuffer) -> CGImage {
    WindowCapture.bitmap(pixel, width: width, height: height)!
}
let live = buffer(64, padding: 11)
let single = buffer(256, padding: 173)
precondition(CVPixelBufferGetBytesPerRow(live) != CVPixelBufferGetBytesPerRow(single))
precondition(WindowCapture.bitmap(live, width: height, height: width) == nil)
precondition(WindowCapture.bitmap(buffer(64, padding: 0, format: kCVPixelFormatType_32ARGB),
                                   width: width, height: height) == nil)
let first = convert(live), second = convert(single)
let bounds = CGRect(x: -1040, y: 16, width: Double(width)/2, height: Double(height)/2)
func matches(_ current: CGImage, _ receipt: [String: Any], x: Int, y: Int) -> Bool {
    pointerStillMatches(current, proof: receipt, local: CGPoint(x: (Double(x)+0.5)/2, y: (Double(y)+0.5)/2),
                        bounds: bounds)
}
let (read, _) = windowEvidence(first, view: "overview", geometry: "synthetic", previous: nil, region: nil)
let proof = read["signature"] as! [String: Any]
let (unchanged, crop) = windowEvidence(second, view: "changes", geometry: "synthetic", previous: proof, region: nil)
precondition(unchanged["changed"] as? Bool == false && crop == nil)
let alternate = convert(buffer(64, padding: 11, space: CGColorSpace.displayP3))
precondition(!matches(alternate, proof, x: 0, y: 0))
for (x,y) in [(0,0), (127,127), (128,128), (256,0), (0,258), (256,258), (138,205)] {
    precondition(matches(second, proof, x: x, y: y))
    for channel in 0...3 {
        let changed = convert(buffer(256, padding: 173, edit: (x,y,channel)))
        precondition(!matches(changed, proof, x: x, y: y))
        let (difference, _) = windowEvidence(changed, view: "changes", geometry: "synthetic", previous: proof, region: nil)
        let tile = difference["changedRect"] as! [String: Int]
        precondition(tile["x"] == x / 128 * 128 && tile["y"] == y / 128 * 128)
    }
}
let (detail, _) = windowEvidence(first, view: "region", geometry: "synthetic", previous: proof,
                                region: ["x":127,"y":127,"width":2,"height":3], guardPointer:true)
let limited = detail["signature"] as! [String: Any]
precondition(matches(second, limited, x: 128, y: 129))
precondition(!matches(second, limited, x: 126, y: 128))
print("PASS")
`);
});
