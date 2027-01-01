import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

test('a named control needs a complete, bounded AX tree and a usable readback path', {
  skip:process.platform!=='darwin', timeout:90000,
}, t=>{
  const read=file=>readFileSync(new URL('../resources/native-control/'+file,import.meta.url),'utf8');
  const main=read('main.swift'), controls=read('WindowControls.swift');
  const root=mkdtempSync(join(tmpdir(),'momo-ax-tree-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'main.swift'), binary=join(root,'mock');
  // No AppKit import. Compile the resolver against a local AX tree and clock.
  const query=main.slice(main.indexOf('func normalizedLabel('),main.indexOf('enum LabelMatch'));
  const walk=controls.slice(controls.indexOf('struct ControlState'),controls.indexOf('func axAttribute('));
  const resolver=controls.slice(controls.indexOf('private func children('));
  const editing=read('TextSelection.swift');
  const fieldOrder=editing.slice(editing.indexOf('private func safeFieldNames'),editing.indexOf('struct SelectionResult'))+
    editing.slice(editing.indexOf('private func editorName('),editing.indexOf('struct FocusedEditor'));
  writeFileSync(file,String.raw`
import Foundation
import CoreGraphics
import CryptoKit

struct DispatchTime {
    static var nowNS:UInt64 = 0
    let uptimeNanoseconds:UInt64
    static func now() -> DispatchTime { Self(uptimeNanoseconds:nowNS) }
}
enum AXError { case success, attributeUnsupported, noValue, cannotComplete }
let kAXChildrenAttribute="children", kAXTitleAttribute="title", kAXDescriptionAttribute="description"
let kAXSubroleAttribute="subrole", kAXRoleAttribute="role", kAXValueAttribute="value"
let kAXWindowAttribute="window", kAXParentAttribute="parent", kAXIdentifierAttribute="id"
let kAXEnabledAttribute="enabled", kAXTextFieldRole="field", kAXTextAreaRole="editor"
let kAXComboBoxRole="combo", kAXStaticTextRole="static", kAXWindowRole="window"
let kAXCheckBoxRole="check", kAXButtonRole="button", kAXUnknownSubrole="unknown", kAXSwitchSubrole="switch"
let kAXGroupRole="group", kAXDOMIdentifierAttribute="dom"

final class AXUIElement:NSObject {
    let role:String
    var title:String, nodes:[AXUIElement], copies=[Int]()
    var pid:pid_t=7, visible=true, checked=1, reads=0, delay:UInt64=0
    var count:Int?, countError=AXError.success, copyError=AXError.success
    var failedAttribute:String?, detail:String?
    weak var parent: AXUIElement?
    var identifier="", subrole=""
    init(_ nodes:[AXUIElement]=[], role:String="group", title:String="") {
        self.nodes=nodes; self.role=role; self.title=title
    }
}
let window=AXUIElement(role:kAXWindowRole,title:"fixture")
var hitNode:AXUIElement?
func AXUIElementSetMessagingTimeout(_ node:AXUIElement, _ timeout:Float) -> AXError { .success }
func AXUIElementGetPid(_ node:AXUIElement,_ pid:inout pid_t) -> AXError {
    pid=node.pid; node.reads+=1; DispatchTime.nowNS+=node.delay; return .success
}
func AXUIElementGetAttributeValueCount(_ node:AXUIElement,_ key:CFString,_ count:inout Int) -> AXError {
    count=node.count ?? node.nodes.count
    return node.countError
}
func AXUIElementCopyAttributeValues(_ node:AXUIElement,_ key:CFString,_ index:Int,_ limit:Int,
                                   _ result:inout CFArray?) -> AXError {
    node.copies.append(limit)
    result=Array(node.nodes.dropFirst(index).prefix(limit)) as CFArray
    return node.copyError
}
func axAttribute(_ node:AXUIElement,_ key:String) -> CFTypeRef? {
    if key == node.failedAttribute { return nil }
    switch key {
    case kAXParentAttribute: return node.parent
    case kAXDOMIdentifierAttribute: return node.identifier as NSString
    case kAXSubroleAttribute: return node.subrole as NSString
    case kAXRoleAttribute: return node.role as NSString
    case kAXTitleAttribute: return node.title as NSString
    case kAXDescriptionAttribute: return node.detail as NSString?
    case kAXWindowAttribute: return window
    case kAXEnabledAttribute: return true as NSNumber
    case kAXValueAttribute:
        precondition(node.role != kAXTextFieldRole)
        return node.checked as NSNumber
    default: return nil
    }
}
func AXUIElementCopyAttributeValue(_ node:AXUIElement,_ key:CFString,_ result:inout CFTypeRef?) -> AXError {
    if key as String == node.failedAttribute { return .cannotComplete }
    result=axAttribute(node,key as String)
    return result == nil ? .attributeUnsupported : .success
}
func axElement(_ item:CFTypeRef?) -> AXUIElement? { item as? AXUIElement }
func axBounds(_ node:AXUIElement) -> CGRect? {
    hitNode=node.visible ? node : nil
    return CGRect(x:4,y:3,width:10,height:10)
}
func AXUIElementCreateSystemWide() -> AXUIElement { window }
func AXUIElementCopyElementAtPosition(_ node:AXUIElement,_ x:Float,_ y:Float,
                                      _ result:inout AXUIElement?) -> AXError {
    result=hitNode; return .success
}
`+query+walk+resolver+fieldOrder+String.raw`
func button(_ nodes:[AXUIElement]=[],_ title:String="Find",_ role:String=kAXButtonRole) -> AXUIElement {
    AXUIElement(nodes,role:role,title:title)
}
func leaves(_ count:Int) -> [AXUIElement] { (0..<count).map { _ in AXUIElement() } }
func chain(_ count:Int,_ end:AXUIElement) -> AXUIElement {
    (0..<count).reduce(end) { node,_ in AXUIElement([node]) }
}
let controls=WindowControls(window:window,pid:7,bounds:CGRect(x:0,y:0,width:100,height:100),query:"find")
func checkNeighbours() {
    func group(_ nodes:[AXUIElement]) -> AXUIElement {
        let container=AXUIElement(nodes)
        for n in nodes { n.parent=container }
        return container
    }
    func destination(_ node:AXUIElement,_ reverse:Bool=false) -> String? {
        adjacentField(to:node,in:window,pid:7,reverse:reverse,available:{true})?["field"]
    }
    let a=AXUIElement(role:kAXTextFieldRole), b=AXUIElement(role:kAXTextFieldRole)
    let la=AXUIElement(role:kAXStaticTextRole), lb=AXUIElement(role:kAXStaticTextRole)
    a.identifier="first"; b.identifier="second"
    let first=ControlState.identity(["field","first"]), second=ControlState.identity(["field","second"])
    let flat=group([la,a,lb,b])
    withExtendedLifetime(flat) {
        let predicted=adjacentField(to:a,in:window,pid:7,reverse:false,available:{true})
        precondition(predicted?["focus"] == ControlState.focusIdentity(kAXTextFieldRole,"","",axBounds(b)))
        precondition(destination(a)==second && destination(b,true)==first)
        precondition(destination(a,true)==nil && destination(b)==nil)
        precondition(adjacentField(to:a,in:window,pid:7,reverse:false,available:{false})==nil)
        b.identifier=""; precondition(destination(a)==nil)
        b.identifier="pinInput"; precondition(destination(a)==nil)
        b.identifier="second"; b.subrole="secure"; precondition(destination(a)==nil)
        b.subrole=""; b.pid=8; precondition(destination(a)==nil)
        b.pid=7; b.failedAttribute=kAXDOMIdentifierAttribute; precondition(destination(a)==nil)
        b.failedAttribute=nil; flat.count=2; precondition(destination(a)==nil)
        flat.count=nil; flat.nodes.insert(button(),at:2); precondition(destination(a)==nil)
        flat.nodes=[a,a,b]; precondition(destination(a)==nil)
        flat.nodes=leaves(63)+[a,b]; precondition(destination(a)==nil)
    }
    let rows=group([group([la,a]),group([lb,b])])
    withExtendedLifetime(rows) {
        precondition(destination(a)==second && destination(b,true)==first)
        rows.nodes[1].nodes.append(AXUIElement(role:kAXTextFieldRole))
        precondition(destination(a)==nil)
    }
}
checkNeighbours()
func check(_ name:String,_ nodes:[AXUIElement],_ expected:String,path:[Int]?=nil,
           available:()->Bool={true}) {
    window.nodes=nodes
    let match=controls.resolve(available:available)
    let result=match.evidence["match"] as! String
    if result != expected { print("\(name): expected \(expected), got \(result)"); return }
    if case .unique(let item,let state)=match {
        let current=controls.readback(item,path:state.path,available:{true})
        if current?.token != state.token || path != nil && state.path != path! { print(name+": bad readback") }
    }
}
check("wide",leaves(500)+[button()],"unique",path:[500])
if window.copies != [502,1] { print("expected one bounded enumeration and one exact readback") }
check("deep",[chain(32,button())],"unique",path:Array(repeating:0,count:33))
check("split",[AXUIElement(leaves(180)),AXUIElement(leaves(180)+[button()])],"unique",path:[1,180])
check("wide absent",leaves(300),"missing")
check("last duplicate",[button()]+leaves(500)+[button()],"ambiguous")
check("late subtree duplicate",[button(),AXUIElement(leaves(300)+[chain(31,button())])],"ambiguous")
let repeated=button()
check("same object on two paths",[repeated,AXUIElement([repeated])],"ambiguous")
let fallback=button([],""); fallback.detail="Find"
check("description fallback",[fallback],"unique")
for key in [kAXTitleAttribute,kAXDescriptionAttribute,kAXSubroleAttribute] {
    let interrupted=button([],key == kAXDescriptionAttribute ? "" : "Find")
    interrupted.failedAttribute=key
    check("failed "+key,[button(),interrupted],"unavailable")
}
let noFallback=button(); noFallback.failedAttribute=kAXDescriptionAttribute
check("title needs no description",[noFallback],"unique")
for role in [kAXButtonRole,kAXCheckBoxRole] {
    check("matched parent "+role,[button([button()],"Find",role)],"ambiguous")
    check("other parent "+role,[button(),button([button()],"Other",role)],"ambiguous")
    check("other parent first "+role,[button([chain(3,button())],"Other",role),button()],"ambiguous")
    check("nested only "+role,[button([chain(3,button())],"Other",role)],"unavailable")
    check("decoration "+role,[button([AXUIElement(role:kAXStaticTextRole)],"Find",role)],"unique")
    check("matching leaf "+role,[button([],"Find",role)],"unique")
}
let hidden=button(); hidden.visible=false
let foreign=button(); foreign.pid=99
let failed=AXUIElement(); failed.countError = .cannotComplete
let failedMatch=button(); failedMatch.countError = .cannotComplete
check("unreadable matched children",[failedMatch],"unavailable")
let leaf=button(); leaf.countError = .attributeUnsupported
check("no child attribute",[leaf],"unique")
let short=AXUIElement([button()]); short.count=2
let grown=AXUIElement([AXUIElement(),button()]); grown.count=1
let lost=AXUIElement([button()]); lost.copyError = .cannotComplete
let loop=AXUIElement(); loop.nodes=[loop]
let overflow=AXUIElement(); overflow.count=Int.max
for (name,node) in [("hidden",hidden),("foreign",foreign),("failed",failed),("short",short),
                    ("grew",grown),("lost",lost),("cycle",loop),("overflow",overflow)] {
    check(name,[button(),node],"unavailable")
}
loop.nodes=[]
if loop.reads > 48 { print("walked a cycle past the depth limit") }
if !overflow.copies.isEmpty { print("copied over budget") }
let slow=AXUIElement(); slow.delay=550_000_000
check("deadline",[button(),slow],"unavailable")
slow.delay-=1
check("within deadline",[button(),slow],"unique")
let last=AXUIElement()
check("revoked",[button(),last],"unavailable",available:{ last.reads==0 })
let privateField=button()
for role in [kAXTextFieldRole,kAXTextAreaRole,kAXComboBoxRole,kAXStaticTextRole,kAXWindowRole] {
    check("scoped "+role,[button(),AXUIElement([privateField],role:role)],"unique")
}
if privateField.reads != 0 { print("visited an excluded subtree") }
// A late match is usable only when the rest of the tree was actually read.
// Simulate the same large window with fast and slow AX calls.
let rows=leaves(2304)
for row in rows { row.delay=100_000 }
check("late checkbox",rows+[button([],"Find",kAXCheckBoxRole)],"unique",path:[2304])
check("duplicate beyond 2k",[button()]+rows+[button()],"ambiguous")
check("two large subtrees",[AXUIElement(leaves(1500)),AXUIElement(leaves(1500)+[button()])],
      "unique",path:[1,1500])
let reads=rows.last!.reads
let firstReads=rows[0].reads
for row in rows { row.delay=300_000 }
check("incomplete large tree",[button()]+rows,"unavailable")
if rows[0].reads != firstReads+1 { print("large tree was not visited") }
if rows.last!.reads != reads { print("scanned beyond the time budget") }
check("node limit",[button(),AXUIElement(leaves(4094))],"unavailable")
check("depth limit",[button(),chain(48,button())],"unavailable")
check("exact node budget",leaves(4094)+[button()],"unique",path:[4094])
check("exact depth budget",[chain(47,button())],"unique")
let indexed=button()
window.nodes=[indexed]
window.copies=[]
if controls.readback(indexed,path:[-1],available:{true}) != nil ||
   controls.readback(indexed,path:[4096],available:{true}) != nil ||
   !window.copies.isEmpty { print("invalid index") }
window.nodes=[button()]
if controls.readback(indexed,path:[0],available:{true}) != nil { print("replacement accepted") }

// Re-rendering the same label, bounds and checked state does not prove that
// the original checkbox changed. In either case send exactly one press.
for replace in [false,true] {
    let target=button([],"Find",kAXCheckBoxRole)
    target.checked=0
    window.nodes=leaves(2304)+[target]
    guard case .unique(let item,let state)=controls.resolve(available:{true}),
          state.path == [2304], state.checked == false else { print("checkbox not found"); continue }
    var presses=0
    let receipt=applyControl(.setChecked(true),token:state.token,read:{
        controls.readback(item,path:state.path,available:{true})
    },press:{
        presses+=1
        if replace { window.nodes[2304]=button([],"Find",kAXCheckBoxRole) }
        else { target.checked=1 }
        return true
    },keepWaiting:{false})
    if presses != 1 || receipt?["executed"] as? Bool != true ||
       receipt?["verified"] as? Bool != !replace ||
       (replace ? receipt?["checked"] != nil : receipt?["checked"] as? Bool != true) {
        print("wrong checkbox receipt")
    }
}
`);
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const args=existsSync(sdk)?['-sdk',sdk]:[];
  execFileSync('swiftc',[...args,'-j','1',file,'-o',binary],{timeout:60000,cwd:root});
  assert.equal(execFileSync(binary,[],{encoding:'utf8',timeout:5000,cwd:root}).trim(),'');
});
