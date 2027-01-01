import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {NativeControl,nativeErrorCode} from '../src/core/native-control.mjs';

const reasons=['REVIEW_SEND','REVIEW_DELETE','REVIEW_PAYMENT'];
const target={windowId:12,ownerPid:45,bundleId:'test.app',path:'/Applications/Fixture.app',
  bounds:{x:-380,y:24,width:310,height:200}};

test('all commit paths consume their reference and return only the fixed local handoff reason',async t=>{
  for (const command of [
    {action:'click',x:20,y:30}, {action:'right_click',x:20,y:30},
    {action:'double_click',x:20,y:30}, {action:'drag',x:20,y:30,toX:32,toY:52},
    {action:'press'}, {action:'set_checked',checked:true}, {action:'set_checked',checked:false},
    {action:'key',key:'enter'}, {action:'key',key:'delete'}, {action:'key',key:'backspace'},
  ]) for(const code of reasons) {
    assert.equal(nativeErrorCode(Error(code)),code);
    assert.equal(nativeErrorCode(Error(code+' PRIVATE')),'NATIVE_UNAVAILABLE');
    let attempted=0;
    const host=new NativeControl(()=>{},async input=>{
      if(input.action==='targets')return {targets:[target],observationProtocol:1,inputProtocol:1,
        controlProtocol:1,pointerProtocol:1};
      if(input.action==='observe') {
        if(input.view==='control') return {
          view:input.view,match:'unique',controlToken:'a'.repeat(64),enabled:true,
          bounds:target.bounds,geometry:'one',inputProof:{ready:true},
          ...(command.action==='press'?{role:'AXButton'}:{role:'AXCheckBox',checked:!command.checked}),
        };
        writeFileSync(input.output,'synthetic');
        return {bounds:target.bounds,geometry:'one',signature:{w:620,h:400,tiles:['LOCAL']},inputProof:{ready:true}};
      }
      assert.equal(input.action,command.action);
      assert.equal(input.inputLease,true);
      attempted++;
      throw Error(code);
    });
    t.after(()=>host.stop());
    const permit={expiresAt:Date.now()+4000};
    const {bindingId}=await host.start({...target,permissions:['observe','interact'],permit});
    const named=command.action==='press'||command.action==='set_checked';
    const seen=await host.observe(permit,bindingId,named?{view:'control',query:'Synthetic'}:{view:'overview'});
    const act=command=>host.action(command,permit,seen.version,bindingId);
    for(const key of ['approval','review','confirmation','approved','playerConfirmed']) {
      await assert.rejects(act({...command,[key]:true}),/ACTION_DENIED/);
    }
    assert.equal(attempted,0);
    await assert.rejects(act(command),e=>e.message===code);
    await assert.rejects(act({action:'key',key:'enter'}),/STALE_OBSERVATION/);
    assert.equal(attempted,1);
    assert.equal(host.inputProof,null);
    assert.equal(host.controlRef,null);
  }
});

test('Swift review uses only the actual action label, keyboard target and bounded structural signals', {
  skip:process.platform!=='darwin', timeout:110000,
}, t=>{
  // Only pure classifiers execute. The AX adapter is compiled but never run.
  const source=fileURLToPath(new URL('../resources/native-control/',import.meta.url));
  const native=readFileSync(join(source,'main.swift'),'utf8');
  const query=native.slice(native.indexOf('func normalizedLabel('),native.indexOf('enum LabelMatch'));
  const home=mkdtempSync(join(tmpdir(),'momo-review-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file=join(home,'main.swift');
  writeFileSync(file,'import AppKit\n'+query+String.raw`
func button(_ caption:String, role:String=kAXButtonRole, enabled:Bool=true) -> CommitControl? {
    CommitControl(role:role,caption:caption,enabled:enabled)
}
let groups:[(PlayerReview,[String])] = [
  (.send,["Send","  SEND  ","Ｓｅｎｄ","Send message","Send (Enter)","Send  (Ctrl+Enter)",
          "Send email","Publish","Post comment","发送","发送(S)","发送（Ctrl+Enter）","立即发送","发布","傳送","确认转发",
          "送信する","メッセージを送信","投稿する","Envoyer maintenant","Enviar mensaje","Jetzt senden","메시지 보내기",
          "Confirm send","確認傳送","确认发送邮件","Confirmer l’envoi","Confirmar envío","Senden bestätigen"]),
  (.delete,["Delete","Delete permanently","Permanently delete","Empty Trash","Delete forever",
            "Delete account","永久删除","删除","清空废纸篓","彻底删除","完全に削除","ゴミ箱を空にする",
            "Supprimer définitivement","Eliminar archivo","Endgültig löschen","영구 삭제",
            "Confirm delete","删除此文件","確定刪除","Confirmer la suppression","Confirmar eliminación","Löschen bestätigen"]),
  (.payment,["Pay","Pay now","Place order","Confirm purchase","Send money","Confirm transfer",
             "Pay $19.99","Pay €1,099.95","Pay USD 24.50","确认支付","付款","立即支付 ￥88.00",
             "确认付款 66 元","确认转账","提交订单","注文を確定する","支払う","1,250円を支払う",
             "Payer maintenant","Pagar ahora","Zahlung bestätigen","주문하기"]),
]
for (kind,labels) in groups {
    for label in labels {
        guard let item=button(label),item.kind==kind else { fatalError("missing known label "+label) }
        precondition(button(label,enabled:false) == nil)
        for role in [kAXMenuItemRole,kAXCheckBoxRole] {
            precondition(button(label,role:role)?.kind == kind)
            precondition(button(label,role:role,enabled:false) == nil)
        }
        for role in [kAXTextFieldRole,kAXStaticTextRole,kAXImageRole,kAXGroupRole,kAXWindowRole] {
            precondition(button(label,role:role)==nil)
        }
        precondition(keyReview("enter",role:kAXButtonRole,focused:item)==kind)
        precondition(keyReview("enter",role:kAXWindowRole,primary:item)==(item.modifiedShortcut ? nil : kind))
        for key in ["tab","shiftTab","escape","back","home","address","left","up","reload"] {
            precondition(keyReview(key,role:kAXButtonRole,focused:item,primary:item)==nil)
        }
    }
}
for label in ["Save draft","Send settings","Sending…","Delete line","Do not delete","Delete…",
              "Move to Trash","Pay later","Review payment","Add payment method","Payment history",
              "Send this page your password","Confirm","OK","Next","Continue","Search","Send $x",
              "Delete file\nDo not ask","Pay $42 only after review","发送设置","删除线","另存为草稿",
              "付款说明","查看订单","支付方式","转账记录","検索","下書きを保存","支払い方法"] {
    if button(label) != nil { fatalError("unexpected action "+label) }
}
precondition(button("Delete",role:kAXMenuItemRole)?.kind == .delete)
precondition(button("Delete permanently",role:kAXMenuItemRole)?.kind == .delete)
precondition(button("Send",role:"AXLink")==nil)
let send=button("Send")!, pay=button("Pay now")!, erase=button("Delete permanently")!
for control in [send,pay,erase] {
    precondition(keyReview("enter",role:kAXTextFieldRole,subrole:kAXSearchFieldSubrole,primary:control)==nil)
    precondition(keyReview("enter",role:kAXTextFieldRole,identifier:"address-bar",primary:control)==nil)
    precondition(keyReview("enter",role:kAXTextAreaRole,identifier:"draft",primary:control)==nil)
    for role in [kAXTextAreaRole,kAXTextFieldRole,kAXComboBoxRole] {
        for key in ["delete","backspace"] {
            precondition(keyReview(key,role:role,primary:control)==nil)
        }
    }
}
precondition(keyReview("delete",role:kAXRowRole)==nil)
precondition(keyReview("delete",role:kAXButtonRole,focused:erase) == .delete)
precondition(keyReview("enter",role:kAXTextFieldRole,primary:pay) == .payment)
precondition(keyReview("enter",role:kAXTextAreaRole,identifier:"message-input",adjacent:send) == .send)
precondition(keyReview("enter",role:kAXTextFieldRole,identifier:"聊天输入框",adjacent:send) == .send)
precondition(keyReview("enter",role:kAXTextAreaRole,adjacent:button("送信 (Enter)")) == .send)
precondition(keyReview("enter",role:kAXTextAreaRole,identifier:"chatInput",adjacent:button("Send (Ctrl+Enter)"))==nil)
precondition(keyReview("enter",role:kAXTextAreaRole,adjacent:send)==nil)
precondition(keyReview("enter",role:kAXTextFieldRole,identifier:"messageinput")==nil)
precondition(keyReview("enter",role:kAXTextFieldRole,adjacent:pay)==nil)
for label in ["Pay now (Ctrl+Enter)","Send (Cmd+Enter)","Delete (Ctrl+Enter)"] {
    for other in ["Send (Enter)","Send","Send (Cmd+Enter)","Other"] {
        let reason=keyReview("enter",role:kAXTextFieldRole,identifier:"chatInput",
                             primary:button(label),adjacent:button(other))
        precondition(reason==(["Send (Enter)","Send"].contains(other) ? .send:nil))
    }
}
func unrelated() -> CommitControl? { fatalError("examined unrelated controls") }
precondition(keyReview("enter",role:kAXTextFieldRole,identifier:"search",primary:unrelated())==nil)
precondition(keyReview("enter",role:kAXButtonRole,focused:pay,primary:unrelated()) == .payment)
precondition(keyReview("enter",role:kAXTextFieldRole,subrole:kAXSearchFieldSubrole,adjacent:unrelated())==nil)
precondition(keyReview("backspace",role:kAXTextAreaRole,adjacent:unrelated())==nil)
print("review-ok")
`);
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const binary=join(home,'review');
  const args=existsSync(sdk)?['-sdk',sdk]:[];
  execFileSync('swiftc',[...args,file,join(source,'ActionReview.swift'),join(source,'WindowControls.swift'),
                        '-o',binary],{cwd:home,timeout:90000});
  assert.equal(execFileSync(binary,[],{encoding:'utf8',timeout:6000,cwd:home}).trim(),'review-ok');
});
