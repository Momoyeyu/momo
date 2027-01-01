import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

test('the local review checks the owned pointer and keyboard target, not text or another window', {
  skip: process.platform !== 'darwin', timeout: 110000,
}, t => {
  const read = file => readFileSync(new URL('../resources/native-control/'+file,import.meta.url),'utf8');
  const main = read('main.swift');
  const query = main.slice(main.indexOf('func normalizedLabel('),main.indexOf('enum LabelMatch'));
  const review = read('ActionReview.swift'), controls = read('WindowControls.swift');
  const home = mkdtempSync(join(tmpdir(),'momo-review-ax-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file = join(home,'main.swift'), binary = join(home,'probe');
  // Compile the production classifier and AX adapter against a purely local
  // object graph. No system AX application, window or event sink is created.
  writeFileSync(file,String.raw`
import Foundation
import CryptoKit
let kAXButtonRole="AXButton", kAXMenuItemRole="AXMenuItem", kAXCheckBoxRole="AXCheckBox"
let kAXGroupRole="AXGroup", kAXWindowRole="AXWindow", kAXMenuRole="AXMenu"
let kAXMenuBarItemRole="AXMenuBarItem", kAXTextFieldRole="AXTextField", kAXTextAreaRole="AXTextArea"
let kAXComboBoxRole="AXComboBox", kAXSearchFieldSubrole="AXSearchField"
let kAXTitleAttribute="title", kAXEnabledAttribute="enabled", kAXRoleAttribute="role"
let kAXDescriptionAttribute="description", kAXParentAttribute="parent", kAXWindowAttribute="window"
let kAXChildrenAttribute="children", kAXSelectedChildrenAttribute="selected"
let kAXFocusedUIElementAttribute="focused", kAXDefaultButtonAttribute="primary"
let kAXSubroleAttribute="subrole", kAXIdentifierAttribute="identifier"
enum AXError { case success, cannotComplete, attributeUnsupported, noValue }
final class AXUIElement: NSObject {
    let role:String, title:String
    var enabled=true, owner:pid_t=7
    var parent:AXUIElement?, root:AXUIElement?, detail:String?, identifier:String?
    var children=[AXUIElement](), selected=[AXUIElement]()
    init(_ role:String, _ title:String="", _ parent:AXUIElement?=nil) {
        self.role=role; self.title=title; self.parent=parent
    }
}
let window=AXUIElement(kAXWindowRole), app=AXUIElement("app")
var focused:AXUIElement?, primary:AXUIElement?, labelReads=0
func axAttribute(_ item:AXUIElement, _ key:String) -> CFTypeRef? {
    if key=="title" || key=="description" {
        guard ![kAXTextAreaRole,kAXTextFieldRole,kAXComboBoxRole,"AXStaticText"].contains(item.role)
        else { fatalError("queried text which was not a control label") }
        labelReads+=1
    }
    switch key {
    case "window": return item.root ?? window
    case "role": return item.role as NSString
    case "title": return item.title as NSString
    case "description": return item.detail as NSString?
    case "identifier": return item.identifier as NSString?
    case "parent": return item.parent
    case "enabled": return item.enabled as NSNumber
    case "primary": return primary
    case "focused": return focused
    case "subrole": return nil
    default: fatalError("unexpected read "+key)
    }
}
func axElement(_ value:CFTypeRef?) -> AXUIElement? { value as? AXUIElement }
func AXUIElementSetMessagingTimeout(_ item:AXUIElement,_ time:Float)->AXError { .success }
func AXUIElementCreateApplication(_ pid:pid_t)->AXUIElement { app }
func AXUIElementGetPid(_ item:AXUIElement,_ pid:inout pid_t)->AXError {pid=item.owner;return .success}
func AXUIElementGetAttributeValueCount(_ item:AXUIElement,_ key:CFString,_ n:inout Int)->AXError {
    n = key as String == "selected" ? item.selected.count : item.children.count
    return .success
}
func AXUIElementCopyAttributeValues(_ item:AXUIElement,_ key:CFString,_ first:Int,_ limit:Int,
                                    _ value:inout CFArray?)->AXError {
    let nodes = key as String == "selected" ? item.selected : item.children
    value = Array(nodes.dropFirst(first).prefix(limit)) as CFArray
    return .success
}
` + query + controls.slice(controls.indexOf('struct ControlState'),controls.indexOf('enum ControlProbe')) +
      controls.slice(controls.indexOf('enum ControlOperation'),controls.indexOf('func axAttribute(')) +
      review.slice(review.indexOf('enum PlayerReview')) + String.raw`
let review=ActionReview(pid:7,window:window)
var checks=0
func expect(_ description:String, _ actual:PlayerReview?, _ expected:PlayerReview?) {
    checks+=1
    if actual != expected { print(description, "expected", expected?.rawValue ?? "no review",
                                 "got", actual?.rawValue ?? "no review") }
}
let risks:[(PlayerReview,[String])] = [
    (.send,["Send now","确认发送","メッセージを送信","Envoyer","Enviar","Senden","보내기"]),
    (.delete,["Delete","删除","削除","Delete permanently","永久删除","完全に削除",
              "Supprimer","Eliminar","Löschen","삭제"]),
    (.payment,["Pay now","确认支付","注文を確定する","Payer","Pagar","Jetzt bezahlen","결제하기"]),
]
for (reason,labels) in risks {
    for name in labels {
        for role in [kAXMenuItemRole,kAXCheckBoxRole,kAXButtonRole] {
            let item=AXUIElement(role,name)
            let label=AXUIElement("AXStaticText","",item)
            focused=item
            expect(role+" hit "+name,review.activation(item),reason)
            expect(role+" child "+name,review.activation(label),reason)
            expect(role+" Return "+name,review.key("enter"),reason)
            if role != kAXMenuItemRole {
                let checkbox = role == kAXCheckBoxRole
                let state = ControlState(role:role, token:"observed", enabled:true, checked:checkbox ? false : nil, caption:name)
                let action:ControlOperation = checkbox ? .setChecked(true) : .press
                var attempts=0
                let outcome=applyControl(action,token:state.token,read:{state},press:{
                    precondition(action.needsPress(state))
                    if let decision=namedReview(state) {
                        expect("named "+name,decision,reason)
                        return false
                    }
                    attempts+=1
                    return true
                },keepWaiting:{false})
                precondition(outcome==nil && attempts==0 && state.evidence["caption"]==nil)
                if checkbox {
                    let noChange=applyControl(.setChecked(false),token:state.token,read:{state},
                        press:{ fatalError("already in requested state") },keepWaiting:{false})
                    precondition(noChange?["verified"] as? Bool==true && noChange?["executed"] as? Bool==false)
                    precondition(!ControlOperation.setChecked(false).needsPress(state))
                }
            }
            for key in ["tab","shiftTab","escape","down","up","left","right"] {
                expect(role+" navigation "+key,review.key(key),nil)
            }
            item.enabled=false
            expect("disabled "+name,review.activation(label),nil)
            item.enabled=true; item.owner=19
            expect("foreign pid",review.activation(label),nil)
            item.owner=7; item.root=AXUIElement(kAXWindowRole)
            expect("foreign window",review.activation(item),nil)
            item.root=nil
            if role == kAXMenuItemRole {
                let menu=AXUIElement(kAXMenuRole)
                item.parent=menu; menu.selected=[item]; focused=menu
                expect("menu selected Return "+name,review.key("enter"),reason)
                menu.selected=[]
                expect("no selected item "+name,review.key("enter"),nil)
                menu.selected=[item]; item.parent=AXUIElement(kAXMenuRole)
                expect("foreign selection "+name,review.key("enter"),nil)
            }
        }
    }
}
for name in ["Save draft","Delete line","Move left","Submit","Review payment","Pay later","Delete…",
             "发送通知设置","确认","保存草稿","删除线","删除…","付款方式","查看订单","自动续费提醒",
             "送信設定","削除…","支払い方法","下書きを保存","削除しない","OK","Continue",
             "Enregistrer le brouillon","Ne pas supprimer","Mode de paiement","Envoyer…",
             "Guardar borrador","No eliminar","Métodos de pago","Enviar…",
             "Entwurf speichern","Nicht löschen","Zahlungsmethode","Senden…",
             "임시 저장","삭제 취소","결제 수단","보내기…"] {
    for role in [kAXMenuItemRole,kAXCheckBoxRole,kAXButtonRole] {
        let item=AXUIElement(role,name)
        focused=item
        expect("ordinary label "+name,review.activation(item),nil)
        expect("ordinary Return "+name,review.key("enter"),nil)
    }
}
for (name,edit) in [("Delete","Edit"),("删除","编辑"),("削除","編集"),("Supprimer","Édition"),
                    ("Eliminar","Edición"),("Löschen","Bearbeiten"),("삭제","편집")] {
    let field=AXUIElement(kAXTextAreaRole,name)
    let menu=AXUIElement(kAXMenuRole,edit)
    let item=AXUIElement(kAXMenuItemRole,name,menu)
    focused=field
    expect("ordinary text edit "+edit,review.activation(item),nil)
    for key in ["delete","backspace","enter"] { expect("editing "+key,review.key(key),nil) }
    focused=AXUIElement("AXRow")
    expect("delete item "+edit,review.activation(item),.delete)
}
let check=AXUIElement(kAXCheckBoxRole,"")
check.detail="确认支付"
expect("AX description",review.activation(check),.payment)
let neutral=AXUIElement(kAXGroupRole,"Pay")
expect("group caption",review.activation(neutral),nil)
focused=AXUIElement("AXStaticText","Send",AXUIElement(kAXCheckBoxRole,"普通设置"))
expect("unrelated text",review.key("enter"),nil)
precondition(checks>500)
`);
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  execFileSync('swiftc',[...(existsSync(sdk)?['-sdk',sdk]:[]),'-j','1',file,'-o',binary],
    {timeout:90000,cwd:home});
  const result=execFileSync(binary,[],{cwd:home,encoding:'utf8',timeout:10000});
  assert.equal(result.trim(),'');
});
