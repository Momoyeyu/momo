import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

const read = name => readFileSync(new URL('../resources/native-control/' + name, import.meta.url), 'utf8');

test('the foreground action cannot fall through to desktop titles or ask for new permissions', () => {
  const source = read('ForegroundSelection.swift');
  assert.doesNotMatch(source, /\bwindows\(\)|CGRequestScreenCaptureAccess|AXIsProcessTrustedWithOptions/);
  const main = read('main.swift');
  const foreground = main.search(/\bif\s+action\s*==\s*"foreground"\s*\{/);
  const targets = main.search(/\bif\s+action\s*==\s*"targets"\s*\{/);
  assert.ok(foreground !== -1 && targets > foreground);
});

test('Swift rejects ambiguous, protected, ungranted and stale foreground identities', {
  skip: process.platform !== 'darwin', timeout: 90000,
}, t => {
  const root = mkdtempSync(join(tmpdir(), 'momo-foreground-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const sdk = process.env.SDKROOT ||
    join(execFileSync('xcode-select', ['-p'], {encoding:'utf8'}).trim(), 'SDKs', 'MacOSX.sdk');
  const source = read('ForegroundSelection.swift');
  const command = read('main.swift');
  const request = read('WindowRequest.swift');
  const policy = source.slice(0, source.indexOf('// MARK: - Window server'));
  const protectedApps = request.slice(request.indexOf('let permissionSurfaces:'), request.indexOf('// Per-request state'));
  const matches = command.slice(command.indexOf('func matchesTitle('), command.indexOf('func output('));
  const protocol = command.slice(command.indexOf('func windowProtocols('), command.indexOf('// MARK: - Native command'));
  const driver = join(root, 'main.swift');
  const binary = join(root, 'foreground');
  // Compile the real policy and pure identity mapper. No native helper,
  // window enumeration, focus lookup, screen, event or permission APIs run.
  writeFileSync(driver, [policy, protectedApps, matches, protocol, String.raw`
let wire: [String: Any] = ["action":"foreground", "foreground":true, "blocked":["example.hidden"]]
let request = ForegroundQuery(wire)!
let pinned = ForegroundQuery(wire.merging(["ownerPid":37, "windowId":11]) { _, new in new })!
for invalid: [String:Any] in [
    ["action":"targets"], ["foreground":1], ["foreground":false], ["foreground":"true"],
    ["purpose":"minecraft"], ["guardInput":true], ["blocked":false], ["blocked":["foo\nbar"]],
    ["blocked":[""]], ["blocked":[".foo"]], ["blocked":["  example.hidden"]], ["blocked":[1]],
    ["windowId":11], ["ownerPid":37], ["windowId":0, "ownerPid":37], ["windowId":11, "ownerPid":true],
    ["windowId":Int64.max, "ownerPid":37], ["ownerPid":Int64.max, "windowId":11],
    ["windowId":true, "ownerPid":37], ["output":"/tmp/forged"], ["title":"borrowed"],
] {
    precondition(ForegroundQuery(wire.merging(invalid) { _, new in new }) == nil)
}
precondition(ForegroundQuery(["action":"foreground", "foreground":true]) == nil)
let visible = CGRect(x:-600, y:24, width:480, height:300)
let owner = ForegroundOwner(pid:37, bundle:"example.test", path:"/Applications/Test.app", name:"Test")
precondition(owner.allowed(blocked: request.blocked, ownPid: 17))
precondition(!owner.allowed(blocked: request.blocked, ownPid: 37))
for denied in ["Example.Hidden","dev.Momo.Electron","com.apple.systempreferences","com.apple.SecurityAgent",
               "com.apple.loginwindow","com.apple.Terminal","com.apple.ActivityMonitor","com.openai.codex"] {
    let app = ForegroundOwner(pid:37, bundle:denied, path:"/Applications/Test.app", name:"Test")
    precondition(!app.allowed(blocked: request.blocked, ownPid: 17))
}
for name in ["Warp", "Terminal", "iTerm2", "1Password", "DeepSeek Harness"] {
    let app = ForegroundOwner(pid:37, bundle:"com.fixture", path:"/Applications/Test.app", name:name)
    precondition(!app.allowed(blocked: request.blocked, ownPid: 17))
}
var titleReads = 0
func label() -> String? { titleReads += 1; return "selected" }
let focus = ForegroundFocus(owner:owner, bounds:visible, title:"selected - Test")
for role in [kAXMenuRole, kAXMenuItemRole, kAXSheetRole, kAXSecureTextFieldSubrole] {
    precondition(!ForegroundFocus.acceptableField(role: role, subrole: nil))
}
precondition(!ForegroundFocus.acceptableField(role: kAXTextFieldRole, subrole: kAXSecureTextFieldSubrole))
precondition(!ForegroundFocus.acceptableField(role: nil, subrole: nil))
precondition(ForegroundFocus.acceptableField(role: kAXTextFieldRole, subrole: nil))
for pid in [37,38] {
    for bundle in ["example.test", "example.other"] {
        for layer in [0, 3] {
            for onscreen in [true,false] {
                for frame in [visible,visible.offsetBy(dx:1,dy:0)] {
                    let match = focus.matches(pid:pid, bundle:bundle, layer:layer, visible:onscreen, frame:frame, title:label())
                    precondition(match == (pid == 37 && bundle == owner.bundle && layer == 0 && onscreen && frame == visible))
                }
            }
        }
    }
}
precondition(titleReads == 1)
precondition(!focus.matches(pid:37, bundle:owner.bundle, layer:0, visible:true, frame:visible, title:"other"))
for index in 0..<10000 {
    precondition(!focus.matches(pid:100+index, bundle:owner.bundle, layer:0, visible:true, frame:visible, title:label()))
}
precondition(titleReads == 1)
precondition(focus != ForegroundFocus(owner:owner, bounds:visible, title:"changed"))
precondition(focus != ForegroundFocus(owner:owner, bounds:visible.offsetBy(dx:1,dy:0), title:focus.title))
for query in [request,pinned] {
    precondition(query.resolve([11], pid:37) == 11)
    precondition(query.resolve([], pid:37) == nil)
    for rows in [[11,12],[12,11],[11,11],[0],[-1]] {
        precondition(query.resolve(rows, pid:37) == nil)
    }
}
precondition(pinned.resolve([11], pid:38) == nil)
precondition(pinned.resolve([12], pid:37) == nil)
for screen in [false,true] {
    for ax in [false,true] {
        let result = ForegroundQuery.result(screen:screen, accessibility:ax, target:focus.target(id:11))
        let rows = result["targets"] as! [[String:Any]]
        precondition(rows.count == ((screen && ax) ? 1 : 0))
        precondition(result["screenPermission"] as? Bool == screen && result["inputPermission"] as? Bool == ax)
        precondition(result["foregroundProtocol"] as? Int == 1 && result["observationProtocol"] as? Int == 1)
        for protocolName in ["control", "input", "point", "guide", "guideAck", "gameInput"] {
            precondition(result[protocolName+"Protocol"] == nil)
        }
        if let first = rows.first {
            precondition(Set(first.keys) == ["name","ownerPid","windowId","path","bundleId","bounds"])
            precondition(!String(decoding:try! JSONSerialization.data(withJSONObject: first), as:UTF8.self).contains("selected"))
        }
    }
}
let read: [String: Any] = ["action":"observe", "foreground":true, "bundleId":owner.bundle, "path":owner.path,
                           "windowId":11,"ownerPid":37]
let status = read.merging(["view":"status","readFocus":false]) { _, new in new }
precondition(ForegroundQuery.isRead(status))
for bad in ["windowId","ownerPid","foreground","path","bundleId"] {
    var missing = status
    missing.removeValue(forKey:bad)
    precondition(!ForegroundQuery.isRead(missing))
}
for view in ["status", "overview", "window", "region", "changes", "locate", "control", "unknown"] {
    for action in ["observe","focus","click","type","point","game"] {
        let value = read.merging(["view":view, "action":action]) { _, new in new }
        let expected = action == "observe" && view != "control" && view != "unknown"
        precondition(ForegroundQuery.isRead(value) == expected)
        for flag in ["guardInput","inputLease","readFocus","waitForChange","purpose","inputProof","queryScope"] {
            precondition(!ForegroundQuery.isRead(value.merging([flag:true]) { _, new in new }))
        }
    }
}
print("PASS")
`].join('\n'));
  execFileSync('swiftc', [...(existsSync(sdk) ? ['-sdk', sdk] : []), driver, '-o', binary],
    {timeout:60000, cwd:root});
  assert.equal(execFileSync(binary, [], {encoding:'utf8', timeout:10000, cwd:root}).trim(), 'PASS');
});
