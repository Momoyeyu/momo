import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

test('Swift window evidence preserves a single changed source pixel and crops before scaling', {
  skip:process.platform!=='darwin',
},()=>{
  // Compile only the pure bitmap functions. No window APIs, authorization
  // prompts, screenshots, native control operations or production binary.
  const source=readFileSync(new URL('../resources/native-control/main.swift',import.meta.url),'utf8');
  const parts=source.split('let raw=FileHandle.standardInput.readDataToEndOfFile()');
  assert.equal(parts.length,2);
  const sdk=process.env.SDKROOT || join(execFileSync('xcode-select',['-p'],{encoding:'utf8'}).trim(),'SDKs','MacOSX.sdk');
  const args=existsSync(sdk)?['-sdk',sdk,'-']:['-'];
  const driver=parts[0]+String.raw`
precondition(windowCaptureArguments(41,"frame.png")==["-x","-o","-a","-l","41","frame.png"])
func fixture(_ changed:Bool)->CGImage {
 let w=1024,h=768
 var raw=[UInt8](repeating:255,count:w*h*4)
 if changed {
  let i=(210*w+700)*4
  raw[i+1]=0;raw[i+2]=0
 }
 let provider=CGDataProvider(data:Data(raw) as CFData)!
 let img=CGImage(width:w,height:h,bitsPerComponent:8,bitsPerPixel:32,bytesPerRow:w*4,
                 space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGBitmapInfo(rawValue:CGImageAlphaInfo.premultipliedLast.rawValue),
                 provider:provider,decode:nil,shouldInterpolate:false,intent:.defaultIntent)!
 let png=NSBitmapImageRep(cgImage:img).representation(using:.png,properties:[:])!
 return CGImageSourceCreateImageAtIndex(CGImageSourceCreateWithData(png as CFData,nil)!,0,nil)!
}
let original=fixture(false),modified=fixture(true)
let (base,overview)=windowEvidence(original,view:"overview",geometry:"a",previous:nil,region:nil)
precondition(overview!.width==512 && overview!.height==384)
let (_,budgetImage)=windowEvidence(original,view:"window",geometry:"a",previous:nil,region:nil,windowLimit:512)
precondition(budgetImage!.width==512 && budgetImage!.height==384)
// Reproduce the helper/host JSON roundtrip for numbers and tile hashes.
let previous=try! JSONSerialization.jsonObject(with:JSONSerialization.data(withJSONObject:base["signature"]!)) as! [String:Any]
let (same,empty)=windowEvidence(original,view:"changes",geometry:"a",previous:previous,region:nil)
precondition(empty==nil && same["changed"] as? Bool == false)
// Same PID, geometry and title. Even a one-pixel change near the pointer
// invalidates a click, but a distant clock animation does not.
let logical=CGRect(x:-510,y:159,width:512,height:384)
let point=CGPoint(x:350.0,y:105.0)
precondition(pointerStillMatches(original,proof:previous,local:point,bounds:logical))
precondition(!pointerStillMatches(modified,proof:previous,local:point,bounds:logical))
precondition(pointerStillMatches(modified,proof:previous,local:CGPoint(x:15,y:5),bounds:logical))
precondition(!pointerStillMatches(original,proof:previous,local:CGPoint(x:512,y:0),bounds:logical))
precondition(!pointerStillMatches(original,proof:[:],local:point,bounds:logical))
// A horizontal route from (285,105) to (390,105), plus its ten-point
// marker margin. Neither endpoint touches the changed tile in the middle.
for p in [CGPoint(x:285,y:105),CGPoint(x:390,y:105)] {
 precondition(pointerStillMatches(modified,proof:previous,local:p,bounds:logical))
}
let route=CGRect(x:275,y:95,width:125,height:20)
precondition(pointerStillMatches(original,proof:previous,local:route.origin,bounds:logical,size:route.size))
precondition(!pointerStillMatches(modified,proof:previous,local:route.origin,bounds:logical,size:route.size))
// The top-left and middle do not intersect the changed tile. A box crossing
// into that tile must re-check the end as well. Bounds are half-open at 2x.
let start = CGPoint(x:230,y:50)
let selection = CGSize(width:130,height:70)
precondition(pointerStillMatches(original,proof:previous,local:start,bounds:logical,size:selection))
precondition(!pointerStillMatches(modified,proof:previous,local:start,bounds:logical,size:selection))
precondition(pointerStillMatches(modified,proof:previous,local:start,bounds:logical,
                                 size:CGSize(width:90,height:70)))
precondition(!pointerStillMatches(modified,proof:previous,local:start,bounds:logical,
                                  size:CGSize(width:90.5,height:70)))
precondition(!pointerStillMatches(original,proof:previous,local:start,bounds:logical,
                                  size:CGSize(width:283,height:70)))
precondition(!pointerStillMatches(original,proof:previous,local:start,bounds:logical,
                                  size:CGSize(width:20,height:-1)))
// Drags cover the endpoint even when it starts a new tile. Both directions
// and an exactly horizontal or vertical drag carry the same proof.
for (a,b) in [(CGPoint(x:301,y:105), CGPoint(x:320,y:105)),
              (CGPoint(x:350,y:62), CGPoint(x:350,y:129)),
              (CGPoint(x:301,y:20), CGPoint(x:400,y:147))] {
 for (p,q) in [(a,b),(b,a)] {
  precondition(pointerStillMatches(original,proof:previous,local:p,bounds:logical,through:q))
  precondition(!pointerStillMatches(modified,proof:previous,local:p,bounds:logical,through:q))
 }
}
precondition(!pointerStillMatches(original,proof:previous,local:start,bounds:logical,through:CGPoint(x:512,y:128)))
let (delta,patch)=windowEvidence(modified,view:"changes",geometry:"a",previous:previous,region:nil)
precondition(delta["changed"] as? Bool == true)
precondition(delta["changedRect"] as? [String:Int] == ["x":640,"y":128,"width":128,"height":128])
let full=CGRect(x:0,y:0,width:1536,height:960)
precondition(contextForChange(CGRect(x:384,y:128,width:384,height:384),in:full) ==
             CGRect(x:192,y:0,width:768,height:704))
precondition(contextForChange(CGRect(x:0,y:0,width:128,height:128),in:full) ==
             CGRect(x:0,y:0,width:192,height:192))
precondition(contextForChange(CGRect(x:128,y:128,width:1280,height:768),in:full) == full)
let rect=delta["sourceRect"] as! [String:Int]
precondition(rect==["x":576,"y":64,"width":256,"height":256])
precondition(patch!.width==256 && patch!.height==256)
// The delta retains all hashes for future comparison, but input may only
// address the pixels that were actually published.
let (interactiveDelta,_) = windowEvidence(modified,view:"changes",geometry:"a",
                                         previous:previous,region:nil,guardPointer:true)
let restricted = interactiveDelta["signature"] as! [String:Any]
precondition(restricted["crop"] as? [String:Int] == rect)
precondition((restricted["tiles"] as! [String]).count == 48)
precondition(restricted["partial"] == nil)
for point in [CGPoint(x:287.5,y:105), CGPoint(x:416,y:105),CGPoint(x:350,y:31.5),
              CGPoint(x:350,y:160),CGPoint(x:10,y:10)] {
 precondition(!pointerStillMatches(modified,proof:restricted,local:point,bounds:logical))
}
for point in [CGPoint(x:288,y:32), CGPoint(x:415.5,y:159.5), CGPoint(x:350,y:105)] {
 precondition(pointerStillMatches(modified,proof:restricted,local:point,bounds:logical))
}
precondition(!pointerStillMatches(original,proof:restricted,local:point,bounds:logical))
let (nextDelta,nextImage)=windowEvidence(modified,view:"changes",geometry:"a",
                                        previous:restricted,region:nil,guardPointer:true)
precondition(nextImage==nil && nextDelta["changed"] as? Bool == false)
let (reset,newImage)=windowEvidence(modified,view:"changes",geometry:"b",previous:previous,region:nil)
precondition(reset["baselineReset"] as? Bool == true && reset["changed"]==nil && newImage!.width==512)
let detail=["x":700,"y":210,"width":20,"height":16]
let (region,crop)=windowEvidence(modified,view:"region",geometry:"a",previous:previous,region:detail)
precondition(region["sourceRect"] as? [String:Int] == detail && crop!.width==20 && crop!.height==16)
let rep=NSBitmapImageRep(cgImage:crop!)
precondition(rep.colorAt(x:0,y:0)!.greenComponent<0.1 && rep.colorAt(x:1,y:0)!.greenComponent>0.9)
let (guarded,_)=windowEvidence(original,view:"region",geometry:"a",previous:previous,
                                region:detail,guardPointer:true)
let secured=guarded["signature"] as! [String:Any]
precondition((secured["tiles"] as! [String]).isEmpty)
precondition(pointerStillMatches(original,proof:secured,local:point,bounds:logical))
precondition(!pointerStillMatches(modified,proof:secured,local:point,bounds:logical))
precondition(!pointerStillMatches(original,proof:secured,local:CGPoint(x:349.5,y:105),bounds:logical))
precondition(pointerStillMatches(original,proof:secured,local:point,bounds:logical,size:CGSize(width:10,height:8)))
precondition(!pointerStillMatches(original,proof:secured,local:point,bounds:logical,size:CGSize(width:10.5,height:8)))
precondition(pointerStillMatches(original,proof:secured,local:point,bounds:logical,through:CGPoint(x:359.5,y:105)))
precondition(!pointerStillMatches(original,proof:secured,local:point,bounds:logical,through:CGPoint(x:360,y:105)))
let regionTiles=["x":460,"y":100,"width":260,"height":140]
let (many,_)=windowEvidence(original,view:"region",geometry:"a",previous:previous,
                            region:regionTiles,guardPointer:true)
let manyProof=many["signature"] as! [String:Any]
precondition(pointerStillMatches(original,proof:manyProof,local:start,bounds:logical,size:selection))
precondition(!pointerStillMatches(modified,proof:manyProof,local:start,bounds:logical,size:selection))
let partial=region["signature"] as! [String:Any]
let (afterDetail,snapshot)=windowEvidence(modified,view:"changes",geometry:"a",previous:partial,region:nil)
precondition(afterDetail["baselineReset"] as? Bool == true && afterDetail["changed"]==nil && snapshot!.width==512)

// Odd tile counts, a one-row tail and non-pixel padding exercise the two
// independent bands. Compare each absolute tile with the serial reference.
func checkLargeWindow() {
 let w = 2051, h = 1025, pitch = 8256, columns = 17
 func frame(padding:UInt8, last:UInt8)->CGImage {
  var bytes = [UInt8](repeating:255,count:h*pitch)
  for y in 0..<h { bytes[y*pitch+w*4] = padding }
  for y in stride(from:0,to:h,by:128) {
   for x in stride(from:0,to:w,by:128) {
    bytes[y*pitch+4*x]=UInt8(y/128*columns + x/128)
   }
  }
  bytes[(h-1)*pitch+4*(w-1)] = last
  let provider = CGDataProvider(data:Data(bytes) as CFData)!
  return CGImage(width:w,height:h,bitsPerComponent:8,bitsPerPixel:32,bytesPerRow:pitch,
                 space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGBitmapInfo(rawValue:CGImageAlphaInfo.premultipliedLast.rawValue),
                 provider:provider,decode:nil,shouldInterpolate:false,intent:.defaultIntent)!
 }
 let first = frame(padding:0,last:255)
 let (base,_) = windowEvidence(first,view:"overview",geometry:"odd",previous:nil,region:nil)
 let proof = base["signature"] as! [String:Any], tiles = proof["tiles"] as! [String]
 precondition(tiles.count == columns*9)
 let src = first.dataProvider!.data!
 withExtendedLifetime(src) {
  let pixels = CFDataGetBytePtr(src)!
  for i in tiles.indices {
   let x = i%columns*128, y = i/columns*128
   let tile = CGRect(x:x,y:y,width:min(w-x,128),height:min(h-y,128))
   precondition(tiles[i] == tileDigest(pixels,stride:pitch,bpp:4,pixels:tile))
  }
 }
 let (same,empty) = windowEvidence(frame(padding:1,last:255),view:"changes",geometry:"odd",previous:proof,region:nil)
 precondition(same["changed"] as? Bool == false && empty == nil)
 let altered = frame(padding:2,last:254)
 let (change,_) = windowEvidence(altered,view:"changes",geometry:"odd",previous:proof,region:nil)
 precondition(change["changedRect"] as? [String:Int] == ["x":2048,"y":1024,"width":3,"height":1])
 let crop = ["x":1,"y":1,"width":w-1,"height":h-1]
 let (patch,_) = windowEvidence(first,view:"region",geometry:"odd",previous:proof,region:crop,guardPointer:true)
 let clipped = patch["signature"] as! [String:Any]
 let local = CGPoint(x:w-1,y:h-1), bounds = CGRect(x:0,y:0,width:w,height:h)
 precondition(pointerStillMatches(first,proof:clipped,local:local,bounds:bounds))
 precondition(!pointerStillMatches(first,proof:clipped,local:.zero,bounds:bounds))
 precondition(!pointerStillMatches(altered,proof:clipped,local:local,bounds:bounds))
}
checkLargeWindow()
print("synthetic-window-ok")
`;
  const root=mkdtempSync(join(tmpdir(),'momo-bitmap-test-'));
  try {
    const binary=join(root,'synthetic');
    execFileSync('swiftc',[...args,'-o',binary],{input:driver,timeout:60000});
    assert.equal(execFileSync(binary,[],{encoding:'utf8',timeout:10000}).trim(),'synthetic-window-ok');
  } finally {
    rmSync(root,{recursive:true,force:true});
  }
});
