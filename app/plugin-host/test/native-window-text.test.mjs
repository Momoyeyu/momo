import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';

const home=fileURLToPath(new URL('../resources/native-control/',import.meta.url));
const read=name=>readFileSync(join(home,name),'utf8');

test('native selection never requests text, uses the pasteboard or synthesizes a shortcut',()=>{
  const policy=read('TextSelection.swift');
  assert.doesNotMatch(policy,/NSPasteboard|kAXSelectedTextAttribute|kAXStringForRange|kAXAttributedStringForRange/);
  assert.deepEqual(policy.match(/.*kAXValueAttribute.*/g)?.map(s=>s.trim()),['editable:writable(kAXValueAttribute),']);
  const writes=policy.match(/AXUIElementSetAttributeValue\([^\n]+/g);
  assert.equal(writes?.length,1);
  assert.match(writes[0],/kAXSelectedTextRangeAttribute/);
  const native=read('main.swift');
  const select=native.slice(native.indexOf('else if action=="select_text"'),native.indexOf('else if action=="type"'));
  assert.match(select,/selectText\(/);
  assert.doesNotMatch(select,/CGEvent|postText|Pasteboard|[Mm]odifier/);
});

test('Swift editor ranges preserve every grapheme boundary and stop on every stale read or partial input', {
  skip:process.platform!=='darwin',timeout:110000,
}, t=>{
  // Only synthetic states and text chunks. AX and event adapters are linked,
  // never invoked. No live accessibility request, input or screenshot.
  const root=mkdtempSync(join(tmpdir(),'momo-editor-selection-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=join(root,'main.swift');
  const native=read('main.swift');
  const query=native.slice(native.indexOf('func normalizedLabel('),native.indexOf('enum LabelMatch'));
  writeFileSync(file,'import AppKit\n'+query+String.raw`
let focus="test-focus"
var checks=0
func verified(_ state:SelectionState, _ mode:SelectionMode) {
    let intended=state.selecting(mode)
    var current=state
    var writes=0
    let outcome=selectText(mode,observed:state.stamp(focus),focus:focus,read:{current},write:{range in
        writes+=1
        current=SelectionState(count:state.count,range:range)!
        return true
    })
    precondition(outcome?.actual==intended && outcome?.executed==(intended != state))
    precondition(writes==(intended==state ? 0:1))
    precondition(current.selecting(mode)==current)
    let end=state.range.location+state.range.length
    switch mode {
    case .all: precondition(current.range==NSRange(location:0,length:state.count))
    case .start: precondition(current.range==NSRange(location:0,length:0))
    case .end: precondition(current.range==NSRange(location:state.count,length:0))
    case .collapseStart: precondition(current.range==NSRange(location:state.range.location,length:0))
    case .collapseEnd: precondition(current.range==NSRange(location:end,length:0))
    case .extendStart: precondition(current.range==NSRange(location:0,length:end))
    case .extendEnd: precondition(current.range==NSRange(location:state.range.location,length:state.count-state.range.location))
    }
    checks+=1
}
for length in 0...16 {
    for first in 0...length {
        for end in first...length {
            let state=SelectionState(count:length,range:NSRange(location:first,length:end-first))!
            for mode in SelectionMode.allCases { verified(state,mode) }
        }
    }
}
for text in ["", "普通话", "切り替え", "A🙂e\u{301}👩🏿‍💻🏳️‍🌈", "🇨🇳🌛家👨‍👩‍👧‍👦", "한글", "אַהֲבָה", "نام", "a\r\nb"] {
    var edges=[0]
    for cluster in text { edges.append(edges.last!+String(cluster).utf16.count) }
    for left in edges {
        for right in edges where right>=left {
            let before=SelectionState(count:text.utf16.count,range:NSRange(location:left,length:right-left))!
            for mode in SelectionMode.allCases {
                let next=before.selecting(mode)
                precondition(edges.contains(next.range.location))
                precondition(edges.contains(next.range.location+next.range.length))
                verified(before,mode)
            }
        }
    }
}
for (count,offset,length) in [(0,1,0),(-1,0,0),(1,-1,1),(1,0,-1),(2,2,1),(1,0,Int.max),
                               (Int.max,0,0),(6,Int.max,1)] {
    precondition(SelectionState(count:count,range:NSRange(location:offset,length:length))==nil)
}
let before=SelectionState(count:7,range:NSRange(location:2,length:3))!
let shifted=SelectionState(count:7,range:NSRange(location:3,length:2))!
let resized=SelectionState(count:8,range:before.range)!
// Position alone never enables form navigation. Use stable identifiers of
// eligible single-line editors, never names, contents or document text.
let namedField=traversalField(role:kAXTextFieldRole,subrole:"",identifier:"A1",dom:"")!
precondition(namedField != "A1" && namedField.count==64)
precondition(traversalField(role:kAXTextFieldRole,subrole:"",identifier:"new",dom:"A1")==namedField)
precondition(traversalField(role:kAXTextFieldRole,subrole:"",identifier:"A2",dom:"") != namedField)
precondition(traversalField(role:kAXTextFieldRole,subrole:"",identifier:"   ",dom:"")==nil)
precondition(traversalField(role:kAXTextAreaRole,subrole:"",identifier:"memo",dom:"")==nil)
precondition(traversalField(role:kAXTextFieldRole,subrole:kAXSearchFieldSubrole,identifier:"q",dom:"")==nil)
// An asynchronous editor may expose the exact pre-write state briefly.
// A different range, length or lost object must end verification immediately,
// even if the next read would have reported the expected range.
var delayedConfirmed=0
for mode in SelectionMode.allCases {
    let next=before.selecting(mode)
    precondition(next != before)
    for delay in 0...8 {
        for outcome in [next,shifted,resized,nil] as [SelectionState?] {
            var reads=0, writes=0, pauses=0
            let result=selectText(mode,observed:before.stamp(focus),focus:focus,read:{
                defer { reads+=1 }
                if reads < 2+delay { return before }
                return reads == 2+delay ? outcome : next
            },write:{ range in
                writes+=1
                return range==next.range
            },wait:{ pauses+=1 })
            precondition((result != nil) == (outcome==next))
            precondition(writes==1 && reads==3+delay && pauses==delay)
            if result != nil && delay > 0 { delayedConfirmed+=1 }
        }
    }
    var pauses=0, writes=0
    let expired=selectText(mode,observed:before.stamp(focus),focus:focus,read:{before},
                           write:{ _ in writes+=1; return true },wait:{ pauses+=1 })
    precondition(expired==nil && writes==1 && pauses==8)
    let stable=selectText(mode,observed:next.stamp(focus),focus:focus,read:{next},
                          write:{ _ in fatalError("unexpected write") },wait:{fatalError("unexpected wait")})
    precondition(stable?.executed==false)
}
precondition(delayedConfirmed==56)
let zero=NSRange(location:0,length:0)
precondition(SelectionState(count:7,range:zero,ranges:[]) != nil)
precondition(SelectionState(count:7,range:before.range,ranges:[before.range]) != nil)
for bad in [[],[zero],[before.range,before.range],[before.range,shifted.range]] {
    precondition(SelectionState(count:7,range:before.range,ranges:bad)==nil)
}
for mode in SelectionMode.allCases {
    for index in 0...2 {
        for problem in [nil,shifted,resized] as [SelectionState?] {
            var reads=0,writes=0
            let result=selectText(mode,observed:before.stamp(focus),focus:focus,read:{
                defer{reads+=1}
                return index==reads ? problem : before
            },write:{_ in writes+=1;return true})
            precondition(result==nil && writes==(index==2 ? 1:0))
        }
    }
}
precondition(selectText(.all,observed:before.stamp("other"),focus:focus,read:{before},
                        write:{_ in fatalError("stale field")})==nil)
var writes=0
precondition(selectText(.all,observed:before.stamp(focus),focus:focus,read:{before},
                        write:{_ in writes+=1;return false})==nil && writes==1)
func eligible(_ identifier:String,role:String=kAXTextFieldRole,subrole:String="",flags:Int=15) -> Bool {
    eligibleEditor(role:role,subrole:subrole,identifiers:["",identifier],enabled:(flags&1)>0,
                   focused:(flags&2)>0,editable:(flags&4)>0,selectionWritable:(flags&8)>0)
}
for role in ["AXTextField","AXTextArea"] {
    for mask in 0...15 { precondition(eligible("body",role:role,flags:mask)==(mask==15)) }
    for bad in ["AXSecureTextField","AXUnknown","custom"] {
        precondition(!eligible("body",role:role,subrole:bad))
    }
}
for role in ["AXWebArea","AXStaticText","AXSecureTextField","AXButton","AXComboBox","AXGroup","AXWindow","canvas",""] {
    precondition(!eligible("body",role:role))
}
for id in ["password","pass-word","account.password","verification_code","aPi-Key","oneTimeCode","otp_input",
           "CreditCardNumber","cardCVC","private_key","securityCode","token","PIN","pinEntry","accessToken",
           "newPassword","loginOTPField","card-PIN","pinInput","userOTP","cc-number","mfa_code",
           "登录密码","輸入密碼","验证码","暗証番号","パスワード","認証コード","銀行カード番号"] {
    if eligible(id) { fatalError("sensitive field "+id) }
}
for id in ["body","notes","message_input","shopping","pinboard","spin","SearchBox","标题","本文"] {
    precondition(eligible(id))
}
precondition(eligible("find",subrole:kAXSearchFieldSubrole))
let chunks=textChunks("東京で e\u{301} 👩🏿‍💻 🇨🇳 中文文字を更新",limit:10)!
precondition(chunks.count>2)
func typing(change:Int?=nil,reject:Int?=nil,delayed:Bool=false,takeover:Int?=nil) -> (Bool,Int,Int) {
    var current=before, pending:SelectionState?, count=0, waits=0,reads=0
    let ok=typeIntoSelection(chunks,observed:before.stamp(focus),focus:focus,read:{
        defer { reads+=1 }
        if takeover==reads {return nil}
        if change==count {return shifted}
        return current
    },post:{chunk in
        if count==reject {return false}
        count+=1
        let next=current.appending(units:chunk.count)!
        if delayed {pending=next} else {current=next}
        return true
    },pause:{},wait:{
        waits+=1
        if let next=pending {current=next; pending=nil}
    })
    return (ok,count,waits)
}
precondition(typing()==(true,chunks.count,0))
precondition(typing(delayed:true)==(true,chunks.count,chunks.count))
for i in 0...chunks.count {
    let outcome=typing(change:i)
    precondition(!outcome.0 && outcome.1==i)
}
for i in chunks.indices {
    let outcome=typing(reject:i)
    precondition(!outcome.0 && outcome.1==i)
}
for i in 0...(chunks.count*2) {
    let outcome=typing(takeover:i)
    precondition(!outcome.0 && outcome.1==i/2)
}
var attempts=0,waits=0
let unchanged=typeIntoSelection(chunks,observed:before.stamp(focus),focus:focus,read:{before},
                                 post:{_ in attempts+=1;return true},pause:{},wait:{waits+=1})
precondition(!unchanged && attempts==1 && waits==8)
print("verified",checks)
`);
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const binary=join(root,'test');
  const args=existsSync(sdk)?['-sdk',sdk]:[];
  execFileSync('swiftc',[...args,file,...['TextSelection.swift','WindowControls.swift','DesktopInput.swift'].map(v=>join(home,v)),
                        '-o',binary],{cwd:root,timeout:90000});
  const report=execFileSync(binary,[],{encoding:'utf8',cwd:root,timeout:17000}).trim();
  assert.match(report,/^verified \d+$/);
  assert.ok(Number(report.split(' ')[1])>6800);
});
