import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

test('a click checks the pixels after resolving the window and keeps the same AX hit through review', {
  skip:process.platform!=='darwin',timeout:90000,
},t=>{
  // Compile the production sequence, replacing the AX server, bitmap and
  // event sink. No screen capture, OS event posting or real app access.
  const main=readFileSync(new URL('../resources/native-control/main.swift',import.meta.url),'utf8');
  function part(from,to) {
    const a=main.indexOf(from), b=main.indexOf(to,a);
    assert.ok(a>=0 && b>a);
    return main.slice(a,b);
  }
  const check=part('func checkVisible(', 'func showPixelGuide(');
  const post=part('func performPixelAction(', 'func legacyWindowImage(');
  const sample=part('capture = { legacyWindowImage() }','\n }\n dispatchMain()').split('\n').slice(2).join('\n');
  const root=mkdtempSync(join(tmpdir(),'momo-click-guard-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'main.swift'), binary=join(root,'fixture');
  writeFileSync(file,String.raw`
import Foundation
import struct CoreGraphics.CGRect
import struct CoreGraphics.CGPoint

let fault=CommandLine.arguments[1], action="click"
let input:[String:Any]=["pointerProof":["initial":true]]
let id=4, pid=7, initial=CGRect(x:0,y:0,width:64,height:64)
let p:CGPoint?=CGPoint(x:15,y:19), guide:Int?=nil, isGesture=false
typealias AXUIElement=NSObject
typealias CGImage=Bool
let window=NSObject(), original=NSObject(), other=NSObject()
var lookedUp=false, captured=false, reviewed=false, events=[String]()
func fail(_ reason:String) -> Never { print(reason,events.joined()); exit(0) }
func output(_ result:[String:Bool]) { precondition(result["executed"]==true); print("ok",events.joined()) }
func selectedWindow(_ id:Int,_ pid:Int) -> Int? { 1 }
func focusedWindow(_ row:Int,_ bounds:CGRect) -> (NSObject?,String) {
    // A slow AX lookup can finish after the canvas changed inside the same hit.
    lookedUp=true
    if fault=="lostWindow" { return (nil,"unavailable") }
    return (window,"")
}
func visibleHit(_ point:CGPoint,in approved:AXUIElement?=nil) -> AXUIElement? {
    if fault=="covered" && captured { return nil }
    if fault=="replace" && captured || fault=="reviewChange" && reviewed { return other }
    return original
}
func check() { if fault=="moved" && captured { fail("TARGET_MOVED") } }
func checkInput() {
    if fault=="revokedAtLookup" && lookedUp { precondition(!captured); fail("REVOKED") }
    if fault=="takeover" && reviewed { fail("USER_TAKEOVER") }
    if fault=="revoke" && captured { fail("REVOKED") }
}
struct ActionReview {
    let pid:pid_t, window:AXUIElement
    enum Reason:String { case REVIEW_SEND }
    func activation(_ hit:AXUIElement) -> Reason? {
        reviewed=true
        return fault=="send" && captured ? .REVIEW_SEND : nil
    }
}
func pointerStillMatches(_ image:Bool,proof:[String:Any],local:CGPoint,bounds:CGRect) -> Bool { image }
func showPixelGuide(_ guide:Int,image:Bool) -> Never { fatalError() }
func performGesture(_ point:CGPoint,image:Bool,capture:() async->Bool?) async -> Never { fatalError() }
struct Speed { let clickDelay=0.0 }
let actionSpeed=Speed()
enum Mark:String { case privateState,leftMouseDown="D",leftMouseUp="U",left,mouseEventClickState,cghidEventTap }
class CGEventSource {
    init?(stateID:Mark) {}
    var localEventsSuppressionInterval=0
}
class CGEvent {
    var location=CGPoint.zero
    let kind:Mark
    init?(mouseEventSource:CGEventSource,mouseType:Mark,mouseCursorPosition:CGPoint,mouseButton:Mark) { kind=mouseType }
    func setIntegerValueField(_ field:Mark,value:Int) {}
    func post(tap:Mark) {
        precondition(captured && reviewed)
        events.append(kind.rawValue)
    }
}
struct DesktopWheel {
    init?(action:String,delta:Any?) { fatalError() }
    func event(_ source:CGEventSource) -> CGEvent? { fatalError() }
}
`+check+post+String.raw`
Task { @MainActor in
    let capture: () async -> Bool? = {
        precondition(!captured)
        captured=true
        return !(fault=="changed" && lookedUp)
    }
`+sample+'\n}\ndispatchMain()\n');
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  execFileSync('swiftc',[...(existsSync(sdk)?['-sdk',sdk]:[]),file,'-o',binary],{timeout:60000});
  const outcomes={normal:'ok DU',changed:'STALE_OBSERVATION',replace:'FOCUS_CHANGED',
    lostWindow:'TARGET_WINDOW_NOT_FOCUSED',covered:'TARGET_WINDOW_NOT_FOCUSED',revokedAtLookup:'REVOKED',
    reviewChange:'FOCUS_CHANGED',send:'REVIEW_SEND',takeover:'USER_TAKEOVER',revoke:'REVOKED',moved:'TARGET_MOVED'};
  for(const [fault,expected] of Object.entries(outcomes))
    assert.equal(execFileSync(binary,[fault],{encoding:'utf8',timeout:5000}).trim(),expected,fault);
});
