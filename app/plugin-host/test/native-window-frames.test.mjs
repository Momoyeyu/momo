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
        print("PASS")
    }
}
`);
  execFileSync('swiftc', [...(existsSync(sdk) ? ['-sdk', sdk] : []), '-target', process.arch === 'arm64' ?
    'arm64-apple-macos14.0' : 'x86_64-apple-macos14.0', source, driver, '-o', binary],
    {timeout:60000, cwd:root});
  assert.equal(execFileSync(binary, [], {encoding:'utf8', timeout:10000, cwd:root}).trim(), 'PASS');
});
