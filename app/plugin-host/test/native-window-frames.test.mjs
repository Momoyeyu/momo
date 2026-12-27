import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

test('Swift window reads reuse a filter, never a frame or an expired grant', {
  skip: process.platform !== 'darwin', timeout: 90000,
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'momo-window-frames-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const sdk = process.env.SDKROOT ||
    join(execFileSync('xcode-select', ['-p'], {encoding:'utf8'}).trim(), 'SDKs', 'MacOSX.sdk');
  const source = fileURLToPath(new URL('../resources/native-control/WindowCapture.swift', import.meta.url));
  const driver = join(root, 'fixture.swift');
  const binary = join(root, 'frames');
  // Use identifiers instead of SCWindows. Never request screen access or call a capture API.
  writeFileSync(driver, String.raw`
import Foundation
import ScreenCaptureKit
func fail(_ reason: String) -> Never { fatalError(reason) }

@main struct Fixture {
    @MainActor static func main() async throws {
        let cache = WindowSourceCache<Int>()
        let key = WindowSourceKey(window: 1, pid: 2, bundle: "test.app", geometry: "display-1")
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
        }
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
        for status: SCFrameStatus in [.blank, .suspended, .stopped] {
            let interrupted = FreshWindowFrames<Int>()
            interrupted.offer(1, status: .complete, displayed: 2, now: 3)
            interrupted.offer(1, status: status, displayed: 3, now: 4)
            interrupted.offer(1, status: .complete, displayed: 4, now: 5)
            do {
                _ = try await interrupted.next(after: 1, timeout: 0)
                fatalError("received a frame after interruption")
            } catch is CancellationError {}
        }
        async let waiting = frames.next(after: 10006, timeout: 10_000_000_000)
        try await Task.sleep(nanoseconds: 1_000_000)
        frames.stop()
        do {
            _ = try await waiting
            fatalError("stop must wake a pending read and retire it")
        } catch is CancellationError {}
        print("PASS")
    }
}
`);
  execFileSync('swiftc', [...(existsSync(sdk) ? ['-sdk', sdk] : []), '-target', process.arch === 'arm64' ?
    'arm64-apple-macos14.0' : 'x86_64-apple-macos14.0', source, driver, '-o', binary],
    {timeout:60000, cwd:root});
  assert.equal(execFileSync(binary, [], {encoding:'utf8', timeout:10000, cwd:root}).trim(), 'PASS');
});
