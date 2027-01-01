import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

test('local Vision finds only a unique whole line and returns bounded image coordinates', {
  skip:process.platform!=='darwin',
},()=>{
  // Only compile the image processing functions. No screen reads, AX or TCC.
  const code=readFileSync(new URL('../resources/native-control/main.swift',import.meta.url),'utf8');
  const parts=code.split('let raw=FileHandle.standardInput.readDataToEndOfFile()');
  assert.equal(parts.length,2);
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const args=existsSync(sdk)?['-sdk',sdk,'-']:['-'];
  const driver=parts[0]+String.raw`
import CoreText

precondition(locateQuery("   SaVE  \u{00a0} Report ")=="save report")
precondition(locateQuery(String(repeating:"😀",count:64)) != nil)
precondition(locateQuery(String(repeating:"😀",count:65)) == nil)
precondition(locateQuery(String(repeating:"a\u{0301}",count:33)) == nil)
precondition(locateQuery(nil)==nil && locateQuery(42)==nil)
for invalid in ["","   ","\nSave","A\tB","A\u{2028}B","Z\u{007f}","A\u{0000}B"] {
 precondition(locateQuery(invalid)==nil)
}
let unitBox=CGRect(x:0.125,y:0.75,width:0.25,height:0.125)
guard case .unique(let pixelBox)=matchedLabel([(unitBox,1)],width:1024,height:512) else {fatalError("expected a label")}
precondition(pixelBox==CGRect(x:128,y:64,width:256,height:64))
guard case .unavailable=matchedLabel([(unitBox,0.2)],width:300,height:200) else {fatalError("unsafe match")}
guard case .unavailable=matchedLabel([(CGRect(x:-0.1,y:0,width:0.4,height:0.2),1)],width:300,height:200) else {fatalError("unsafe bounds")}
guard case .ambiguous=matchedLabel([(unitBox,1),(unitBox,0.2)],width:300,height:200) else {fatalError("ambiguous match")}
let tiny=CGRect(x:0,y:0,width:100,height:80)
precondition(labelContext(CGRect(x:10,y:10,width:10,height:12),within:tiny)==tiny)

let ctx=CGContext(data:nil,width:1280,height:800,bitsPerComponent:8,bytesPerRow:0,
                  space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue)!
ctx.setFillColor(gray:1,alpha:1)
ctx.fill(CGRect(x:0,y:0,width:1280,height:800))
func draw(_ label:String,_ x:Int,_ baseline:Int,_ size:CGFloat,_ face:String="Helvetica-Bold") {
 let font=CTFontCreateWithName(face as CFString,size,nil)
 let attrs=[NSAttributedString.Key(kCTFontAttributeName as String):font]
 let line=CTLineCreateWithAttributedString(NSAttributedString(string:label,attributes:attrs))
 ctx.textPosition=CGPoint(x:x,y:800-baseline)
 CTLineDraw(line,ctx)
}
draw("Save Report",62,95,40)
draw("CANCEL",86,406,36)
draw("CANCEL",902,195,42)
draw("Next Page",1032,755,36)
draw("导出文件",578,226,44,"PingFangSC-Medium")
draw("保存する",416,688,48,"HiraginoSans-W5")
let source=ctx.makeImage()!
func locate(_ query:String?) -> ([String:Any],CGImage?) {
 windowEvidence(source,view:"locate",geometry:"synthetic",previous:nil,region:nil,query:locateQuery(query))
}
func checkHit(_ label:String,_ expected:CGRect) {
 let (result,frame)=locate(label)
 precondition(result["match"] as? String=="unique")
 let box=result["labelRect"] as! [String:Int], region=result["sourceRect"] as! [String:Int]
 let x=box["x"]!+box["width"]!/2, y=box["y"]!+box["height"]!/2
 precondition(expected.contains(CGPoint(x:x,y:y)))
 for (axis,span,limit) in [("x","width",1280),("y","height",800)] {
  precondition(region[axis]!>=0 && region[axis]!<=box[axis]!)
  precondition(region[axis]!+region[span]!<=limit && region[axis]!+region[span]!>=box[axis]!+box[span]!)
 }
 precondition(max(frame!.width,frame!.height)<=512)
 let signature=result["signature"] as! [String:Any]
 precondition((signature["tiles"] as! [String]).isEmpty)
 let keys:Set<String>=["view","match","labelRect","sourceRect","sourceWidth","sourceHeight","signature"]
 precondition(Set(result.keys)==keys)
 let encoded=String(data:try! JSONSerialization.data(withJSONObject:result),encoding:.utf8)!
 precondition(!encoded.lowercased().contains(label.lowercased()) && !encoded.contains("confidence"))
}
checkHit(" saVE   REPORT ",CGRect(x:60,y:50,width:290,height:50))
checkHit("Next Page",CGRect(x:1030,y:710,width:224,height:52))
let request=VNRecognizeTextRequest()
request.recognitionLevel = .accurate
let languages=try! request.supportedRecognitionLanguages()
if languages.contains("zh-Hans") {checkHit("导出文件",CGRect(x:570,y:175,width:190,height:60))}
if languages.contains("ja-JP") {checkHit("保存する",CGRect(x:410,y:630,width:207,height:65))}
for (query,expected) in [("CANCEL","ambiguous"),("Save","missing"),("Unknown Item","missing"),("","unavailable")] {
 let (result,frame)=locate(query)
 precondition(frame==nil && result as? [String:String]==["view":"locate","match":expected])
}
if languages.contains("zh-Hans") {
 for partial in ["导出","保存"] {
  let (result,frame)=locate(partial)
  precondition(frame==nil && result["match"] as? String=="missing")
 }
}
// Inspect the real request after the cold run. Device availability depends
// on the machine. Never trade exact labels or recognition quality for speed.
for (label,language) in [("Save Report","en-US"),("导出文件","zh-Hans"),("保存する","ja-JP")] {
 let reader=try! labelReader(for:label)
 guard languages.contains(language) else {precondition(reader==nil);continue}
 precondition(reader?.recognitionLanguages.first==language)
 precondition(reader?.recognitionLevel == .accurate && reader?.usesLanguageCorrection == false)
 if #available(macOS 14.0, *),let reader,let devices=try? reader.supportedComputeStageDevices[.main] {
  let gpu=devices.first { if case .gpu = $0 { return true }; return false }
  let cpu=devices.first { if case .cpu = $0 { return true }; return false }
  if let desired=gpu ?? cpu {precondition(reader.computeDevice(for:.main)==desired)}
 }
}
print("synthetic-locate-ok")
`;
  const root=mkdtempSync(join(tmpdir(),'momo-locate-test-'));
  try {
    const binary=join(root,'test-labels');
    execFileSync('swiftc',[...args,'-o',binary],{input:driver,timeout:60000});
    assert.equal(execFileSync(binary,[],{encoding:'utf8',timeout:30000}).trim(),'synthetic-locate-ok');
  } finally {
    rmSync(root,{recursive:true,force:true});
  }
});
