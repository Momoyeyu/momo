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
let kAXSheetRole="AXSheet", kAXDialogSubrole="AXDialog", kAXSystemDialogSubrole="AXSystemDialog"
let kAXTopLevelUIElementAttribute="top", kAXModalAttribute="modal", kAXCancelButtonAttribute="cancel"
let kAXMenuBarItemRole="AXMenuBarItem", kAXTextFieldRole="AXTextField", kAXTextAreaRole="AXTextArea"
let kAXComboBoxRole="AXComboBox", kAXSearchFieldSubrole="AXSearchField"
let kAXTitleAttribute="title", kAXEnabledAttribute="enabled", kAXRoleAttribute="role"
let kAXDescriptionAttribute="description", kAXParentAttribute="parent", kAXWindowAttribute="window"
let kAXChildrenAttribute="children", kAXSelectedChildrenAttribute="selected"
let kAXFocusedUIElementAttribute="focused", kAXDefaultButtonAttribute="primary"
let kAXSubroleAttribute="subrole", kAXIdentifierAttribute="identifier"
enum AXError { case success, cannotComplete, attributeUnsupported, noValue }
final class AXUIElement: NSObject {
    let role:String
    var title:String, subrole:String?, modal=false, top:AXUIElement?, primary:AXUIElement?, cancel:AXUIElement?
    var headingReads=0
    var enabled=true, owner:pid_t=7
    var parent:AXUIElement?, root:AXUIElement?, detail:String?, identifier:String?
    var children=[AXUIElement](), selected=[AXUIElement]()
    init(_ role:String, _ title:String="", _ parent:AXUIElement?=nil) {
        self.role=role; self.title=title; self.parent=parent
    }
}
let window=AXUIElement(kAXWindowRole), app=AXUIElement("app")
var focused:AXUIElement?
func axAttribute(_ item:AXUIElement, _ key:String) -> CFTypeRef? {
    if key=="title" || key=="description" {
        let dialog = item.role==kAXSheetRole || (item.role==kAXWindowRole &&
            (item.modal || item.subrole==kAXDialogSubrole || item.subrole==kAXSystemDialogSubrole))
        guard [kAXButtonRole,kAXMenuItemRole,kAXCheckBoxRole,kAXMenuRole,"AXLink"].contains(item.role) ||
              (dialog && key=="title")
        else { fatalError("read outside the local control and dialog title") }
        if dialog { item.headingReads+=1 }
    }
    switch key {
    case "window": return item.root ?? window
    case "role": return item.role as NSString
    case "title": return item.title as NSString
    case "description": return item.detail as NSString?
    case "identifier": return item.identifier as NSString?
    case "parent": return item.parent
    case "enabled": return item.enabled as NSNumber
    case "primary": return item.primary
    case "cancel": return item.cancel
    case "top": return item.top
    case "modal": return item.modal as NSNumber
    case "focused": return focused
    case "subrole": return item.subrole as NSString?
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
                    if let decision=review.named(item,state:state) {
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

// A generic confirmation requires the live AX default, a dialog role and an
// explicit commit title. The field, its value and all page content are private.
let dialogs:[(String,String,String,String)] = [
    ("OK","Send message?","Delete file?","Confirm payment"),
    ("确定","确认发送","删除文件？","确认付款"),
    ("確認","確認傳送","確定刪除","確認付款"),
    ("はい","送信の確認","削除の確認","支払いの確認"),
    ("Confirmer","Confirmer l’envoi","Confirmer la suppression","Confirmer le paiement"),
    ("Aceptar","Confirmar envío","¿Eliminar archivo?","Confirmar pago"),
    ("Ja","Nachricht senden?","Löschen bestätigen","Zahlung bestätigen"),
    ("확인","전송 확인","삭제 확인","결제 확인")
]
let field=AXUIElement(kAXTextFieldRole,"private")
let sheet=AXUIElement(kAXSheetRole)
let unsafeChild=AXUIElement("AXStaticText","must not read")
for (yes,send,erase,pay) in dialogs {
    for (name,reason) in [(send,PlayerReview.send),(erase,.delete),(pay,.payment)] {
        let ok=AXUIElement(kAXButtonRole,yes)
        let detail=AXUIElement("AXStaticText","",ok)
        let other=AXUIElement(kAXButtonRole,yes)
        for surface in [window,sheet] {
            window.subrole = surface===window ? kAXDialogSubrole : nil
            surface.title=name
            surface.primary=ok
            surface.children=[unsafeChild,field,other,ok]
            ok.top=surface; other.top=surface; field.top=surface
            let test=surface.role+" "+name+" "+yes
            expect("default hit "+test,review.activation(detail),reason)
            expect("not the default "+test,review.activation(other),nil)
            focused=field
            expect("default Return "+test,review.key("enter"),reason)
            focused=ok
            expect("focused Return "+test,review.key("enter"),reason)
            expect("focus traversal "+test,review.key("shiftTab"),nil)
            let state=ControlState(role:ok.role,token:"observed",enabled:true,checked:nil,caption:locateQuery(yes))
            expect("named "+test,review.named(ok,state:state),reason)
            expect("wrong named object "+test,review.named(other,state:state),nil)
            precondition(state.evidence["caption"]==nil && state.evidence["title"]==nil)
            surface.primary=nil
            expect("lost default "+test,review.activation(ok),nil)
            expect("lost named default "+test,review.named(ok,state:state),nil)
            surface.children=[]
        }
    }
}
// Negative cases use the same live object relationships.
let ok=AXUIElement(kAXButtonRole,"OK",sheet)
ok.top=sheet; field.top=sheet; focused=field
sheet.primary=ok
for heading in ["", "About", "Payment methods", "Delete line", "Paid", "Send later", "Delete…",
                "Delete account settings", "Send message\nPay now", "Do not delete", "确认收货",
                "删除线", "已完成付款", "支払い履歴", "送信済み", "Envoi terminé","Pedido enviado",
                "Zahlungsart","이미 결제됨",String(repeating:"x",count:80)+" Delete"] {
    sheet.title=heading
    expect("benign OK",review.activation(ok),nil)
    expect("benign default",review.key("enter"),nil)
}
sheet.title="Delete file?"
let modal=AXUIElement(kAXButtonRole,"确定",window)
window.title="确认支付"; window.primary=modal; modal.top=window
expect("ordinary window title is not evidence",review.activation(modal),nil)
window.modal=true
expect("explicit modal",review.activation(modal),.payment)
window.modal=false; window.subrole=kAXSystemDialogSubrole
expect("system dialog",review.activation(modal),.payment)
expect("sheet takes precedence",review.key("enter"),.delete)
window.subrole=nil
sheet.primary=nil; window.primary=ok
expect("sheet default on parent",review.key("enter"),.delete)
expect("sheet button confirmed by parent",review.activation(ok),.delete)
let sibling=AXUIElement(kAXSheetRole,"About",window)
field.top=sibling
expect("field in another sheet",review.key("enter"),nil)
sibling.primary=ok
expect("stale default in sibling",review.key("enter"),nil)
field.top=sheet; window.primary=nil; sheet.primary=ok
let edit=AXUIElement(kAXTextAreaRole,"private",sheet)
edit.top=sheet; focused=edit
let initialReads=sheet.headingReads
for key in ["enter","delete","backspace","tab","shiftTab","escape","left","right"] {
    expect("ordinary editing "+key,review.key(key),nil)
}
field.subrole=kAXSearchFieldSubrole; focused=field
expect("search",review.key("enter"),nil)
field.subrole=nil; field.identifier="address-bar"
expect("address bar",review.key("enter"),nil)
field.identifier=nil
focused=AXUIElement(kAXMenuRole)
expect("menu navigation",review.key("enter"),nil)
precondition(sheet.headingReads==initialReads, "editing and navigation read a dialog title")
focused=field
ok.owner=19
expect("foreign default",review.key("enter"),nil)
ok.owner=7; ok.enabled=false
expect("disabled default",review.key("enter"),nil)
ok.enabled=true; sheet.owner=19
expect("foreign sheet",review.activation(ok),nil)
sheet.owner=7; sheet.root=AXUIElement(kAXWindowRole)
expect("foreign document",review.activation(ok),nil)
sheet.root=nil; sheet.cancel=ok
expect("cancel button is not a commit",review.activation(ok),nil)
sheet.cancel=nil
ok.top=nil; ok.parent=AXUIElement(kAXGroupRole,"",sheet)
expect("parent-linked sheet",review.activation(ok),.delete)
ok.top=sheet
// Missing AXTopLevelUIElement may not erase an existing explicit default.
let deep=AXUIElement(kAXTextFieldRole,"private")
var parent=window
for _ in 0..<6 { parent=AXUIElement(kAXGroupRole,"",parent) }
deep.parent=parent; focused=deep
window.primary=AXUIElement(kAXButtonRole,"Send",window)
expect("deep field with direct default",review.key("enter"),.send)
window.primary=nil
focused=field
for (title,reason) in [("Delete confirmation",PlayerReview.delete),("确定要删除吗？",.delete),
                       ("删除此文件？",.delete),("アカウントを削除しますか？",.delete),
                       ("确认发送邮件",.send),("確定要傳送嗎？",.send),("決済の確認",.payment),
                       ("Confirm payment?",.payment),("提交订单？",.payment)] {
    sheet.title=title
    expect("action heading "+title,review.activation(ok),reason)
}
sheet.title="Delete file?"
for label in ["Cancel","No","Learn more","Save draft","Next","Payment methods","关闭","取消","戻る","いいえ"] {
    let action=AXUIElement(kAXButtonRole,label,sheet)
    action.top=sheet; sheet.primary=action
    expect("unrelated action "+label,review.activation(action),nil)
    expect("unrelated default "+label,review.key("enter"),nil)
}
// No AX role or label to infer from a drawing. An icon can carry an
// explicit accessible name, in which case the regular review applies.
let icon=AXUIElement(kAXButtonRole,"",sheet)
icon.top=sheet; sheet.primary=icon
expect("unlabelled icon",review.activation(icon),nil)
icon.detail="Confirm"
expect("icon with a real action label",review.activation(icon),.delete)
expect("canvas has no target",review.activation(AXUIElement("AXImage","",sheet)),nil)
// A word on a page is not authority to bless or block an unrelated action.
sheet.title="About"; sheet.primary=ok
sheet.children=[AXUIElement("AXStaticText","Delete file",sheet),AXUIElement(kAXTextFieldRole,"Send",sheet),ok]
expect("no inference from body or editor",review.activation(ok),nil)
sheet.title="Delete file"; sheet.primary=icon
expect("new default after observation",review.activation(ok),nil)
expect("new default after observation",review.activation(icon),.delete)
sheet.title="About"
expect("title no longer a commit",review.activation(icon),nil)
sheet.title="Delete file"; icon.enabled=false
expect("disabled on re-read",review.activation(icon),nil)
precondition(sheet.headingReads>0)

// A modified default does not intercept plain Return. Check the actual
// adjacent button in a single-line composer, with and without that default
// in the same group. Ordinary fields and ambiguous groups still stay quiet.
let group=AXUIElement(kAXGroupRole,"",window)
let composer=AXUIElement(kAXTextFieldRole,"private",group)
composer.identifier="chatInput"; focused=composer
for label in ["Pay now (Ctrl+Enter)","Send (Cmd+Enter)","Delete (Ctrl+Enter)"] {
    let modified=AXUIElement(kAXButtonRole,label,group)
    window.primary=modified
    for other in ["Send (Enter)","Send","Send (Cmd+Enter)","Other"] {
        let neighbor=AXUIElement(kAXButtonRole,other,group)
        let reason: PlayerReview? = ["Send (Enter)","Send"].contains(other) ? .send : nil
        for buttons in [[neighbor],[modified,neighbor],[neighbor,modified]] {
            group.children=[composer]+buttons
            expect("composer "+label+" "+other,review.key("enter"),reason)
            composer.identifier="search"
            expect("search "+label+" "+other,review.key("enter"),nil)
            composer.identifier="chatInput"
        }
    }
}
group.children=[composer, AXUIElement(kAXButtonRole,"Send",group), AXUIElement(kAXButtonRole,"Pay",group)]
expect("multiple plain commands",review.key("enter"),nil)
group.children=[composer,AXUIElement(kAXButtonRole,"Send",group)]
composer.identifier="title"
expect("ordinary title field",review.key("enter"),nil)
precondition(checks>1000)
`);
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  execFileSync('swiftc',[...(existsSync(sdk)?['-sdk',sdk]:[]),'-j','1',file,'-o',binary],
    {timeout:90000,cwd:home});
  const result=execFileSync(binary,[],{cwd:home,encoding:'utf8',timeout:10000});
  if (result.trim()) t.diagnostic(result.trim());
  assert.equal(result.trim().length,0,'the local review must match every fixture');
});
