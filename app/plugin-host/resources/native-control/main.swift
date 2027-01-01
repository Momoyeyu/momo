import AppKit
import CoreGraphics
import CoreML
import Foundation
import ScreenCaptureKit
import CryptoKit
import ImageIO
import Vision
import Darwin
func fail(_ reason:String) -> Never { print("{\"error\":\"\(reason)\"}"); exit(1) }

func windowCaptureArguments(_ id:Int,_ path:String)->[String] {
 // -l alone also captures attached panels. Exclude them and window shadows
 // so the pixels cover only the rectangle belonging to the selected ID.
 ["-x","-o","-a","-l",String(id),path]
}

func normalizedLabel(_ text:String)->String {
 text.split(whereSeparator:{$0.isWhitespace}).joined(separator:" ")
     .folding(options:.caseInsensitive,locale:Locale(identifier:"en_US_POSIX"))
}

func locateQuery(_ value:Any?)->String? {
 guard let raw=value as? String, raw.rangeOfCharacter(from:.controlCharacters.union(.newlines))==nil else {return nil}
 let trimmed=raw.trimmingCharacters(in:.whitespaces)
 guard (1...64).contains(trimmed.unicodeScalars.count) else {return nil}
 return normalizedLabel(trimmed)
}

enum LabelMatch {
 case unique(CGRect), ambiguous, missing, unavailable
}

// Vision boxes start at the bottom left. The original, unscaled bitmap and
// the input coordinate mapper use the top left. Never infer a partial match.
func matchedLabel(_ hits:[(CGRect,Float)],width:Int,height:Int)->LabelMatch {
 guard hits.count==1 else {return hits.isEmpty ? .missing : .ambiguous}
 let (box,confidence)=hits[0]
 guard (0.5...1).contains(confidence), box.width>0,box.height>0,
       CGRect(x:0,y:0,width:1,height:1).contains(box) else {return .unavailable}
 let w=CGFloat(width), h=CGFloat(height)
 let rect=CGRect(x:box.minX*w,y:(1-box.maxY)*h,width:box.width*w,height:box.height*h)
     .integral.intersection(CGRect(x:0,y:0,width:w,height:h))
 return rect.isEmpty ? .unavailable : .unique(rect)
}

func labelReader(for query: String) throws -> VNRecognizeTextRequest? {
 let request=VNRecognizeTextRequest()
 request.recognitionLevel = .accurate
 request.usesLanguageCorrection=false
 // Use script selection only. Feeding the requested label into customWords
 // could turn a similar looking string into a spurious match.
 let kana=query.unicodeScalars.contains{(0x3040...0x30ff).contains($0.value) || (0xff66...0xff9f).contains($0.value)}
 let han=query.unicodeScalars.contains{(0x3400...0x9fff).contains($0.value) || (0x20000...0x323af).contains($0.value)}
 let languages=kana ? ["ja-JP","en-US"] : han ? ["zh-Hans","zh-Hant","ja-JP","en-US"] : ["en-US"]
 let supported=try request.supportedRecognitionLanguages()
 guard supported.contains(languages[0]) else {return nil}
 request.recognitionLanguages=languages.filter(supported.contains)
 // Vision can stall loading an idle Neural Engine model longer than
 // the host's 12 s deadline. Prefer a supported GPU for the main stage,
 // falling back to CPU. Keep the same language and accuracy settings.
 if #available(macOS 14.0, *), let devices=try? request.supportedComputeStageDevices[.main] {
  var cpu: MLComputeDevice?
  for device in devices {
   switch device {
   case .gpu:
    request.setComputeDevice(device,for:.main)
    return request
   case .cpu: cpu=device
   default: break
   }
  }
  if let cpu { request.setComputeDevice(cpu,for:.main) }
 }
 return request
}

func findWindowLabel(_ image:CGImage,query:String)->LabelMatch {
 do {
  guard let request=try labelReader(for:query) else { return .unavailable }
  try VNImageRequestHandler(cgImage:image,orientation:.up,options:[:]).perform([request])
  guard let observations=request.results else {return .unavailable}
  var hits=[(CGRect,Float)]()
  for observation in observations {
   guard let first=observation.topCandidates(1).first,locateQuery(first.string)==query else {continue}
   hits.append((observation.boundingBox,first.confidence))
   if hits.count>1 {return .ambiguous}
  }
  return matchedLabel(hits,width:image.width,height:image.height)
 } catch {return .unavailable}
}

func labelContext(_ label:CGRect,within full:CGRect)->CGRect {
 let width=min(full.width,max(360,label.width+min(384,label.height*8)))
 let height=min(full.height,max(224,label.height*7))
 return CGRect(x:min(full.width-width,max(0,floor(label.midX-width/2))),
               y:min(full.height-height,max(0,floor(label.midY-height/2))),width:width,height:height)
}

// A change can be a single glyph or a whole row of controls. Preserve
// larger neighborhoods for multi-tile updates, keeping tiny changes legible.
func contextForChange(_ changed:CGRect,in full:CGRect)->CGRect {
 let radius=min(256,max(64,ceil(max(changed.width,changed.height)/2)))
 let local=changed.insetBy(dx:-radius,dy:-radius).intersection(full)
 if local.width*local.height >= full.width*full.height*0.7 {return full}
 return local
}

let tileEdge = 128

func bitmapFormat(_ image: CGImage) -> String {
    "\(image.bitsPerPixel):\(image.bitmapInfo.rawValue):\(String(describing:image.colorSpace?.name))"
}

// Hash actual pixel bytes, never row padding. A crop uses the same absolute
// grid as a full image but has no full-window change baseline.
func tileDigest(_ bytes: UnsafePointer<UInt8>, stride: Int, bpp: Int, pixels: CGRect) -> String {
    var digest = SHA256()
    for row in Int(pixels.minY)..<Int(pixels.maxY) {
        digest.update(bufferPointer: UnsafeRawBufferPointer(
            start: bytes.advanced(by: row * stride + Int(pixels.minX) * bpp),
            count: Int(pixels.width) * bpp))
    }
    return Data(digest.finalize()).base64EncodedString()
}

func pointerStillMatches(_ image: CGImage, proof: [String: Any],
                         local: CGPoint, bounds: CGRect, size: CGSize = .zero, through: CGPoint? = nil) -> Bool {
    let w = image.width, h = image.height, stride = image.bytesPerRow, bpp = image.bitsPerPixel / 8
    guard w > 0, h > 0, w <= 16384, h <= 16384, w*h <= 20_000_000,
          proof["w"] as? Int == w, proof["h"] as? Int == h,
          proof["format"] as? String == bitmapFormat(image),
          (1...8).contains(bpp), bpp * 8 == image.bitsPerPixel, stride >= w*bpp,
          bounds.width.isFinite, bounds.height.isFinite, bounds.width >= 2, bounds.height >= 2,
          local.x >= 0, local.y >= 0, local.x < bounds.width, local.y < bounds.height,
          size == .zero || (size.width > 0 && size.height > 0 &&
                            local.x + size.width <= bounds.width && local.y + size.height <= bounds.height),
          let data = image.dataProvider?.data, CFDataGetLength(data) >= stride*h,
          let bytes = CFDataGetBytePtr(data) else { return false }
    // A box has exclusive right/bottom edges. A drag includes both endpoints
    // in any direction, even if its last pixel is just over a tile boundary.
    let other = through ?? CGPoint(x:local.x+size.width, y:local.y+size.height)
    if through != nil && (size != .zero || !CGRect(origin:.zero, size:bounds.size).contains(other)) {
        return false
    }
    let first = CGPoint(x: min(local.x,other.x) / bounds.width * CGFloat(w),
                        y: min(local.y,other.y) / bounds.height * CGFloat(h))
    let end = CGPoint(x: max(local.x,other.x) / bounds.width * CGFloat(w),
                      y: max(local.y,other.y) / bounds.height * CGFloat(h))
    let x0 = min(w-1, Int(first.x)) / tileEdge, y0 = min(h-1, Int(first.y)) / tileEdge
    let x1 = through != nil ? min(w-1,Int(end.x))/tileEdge : max(x0,(Int(ceil(end.x))-1)/tileEdge)
    let y1 = through != nil ? min(h-1,Int(end.y))/tileEdge : max(y0,(Int(ceil(end.y))-1)/tileEdge)
    let partial = proof["partial"] as? [String: String]
    let tiles = proof["tiles"] as? [String]
    let full = CGRect(x: 0, y: 0, width: w, height: h)
    var coverage = full
    if proof["crop"] != nil || partial != nil {
        guard let rect = proof["crop"] as? [String: Int],
              let l = rect["x"], let t = rect["y"], let width = rect["width"], let height = rect["height"],
              l >= 0, t >= 0, width > 0, height > 0, width <= w-l, height <= h-t else { return false }
        coverage = CGRect(x: l, y: t, width: width, height: height)
        guard coverage.contains(first), end.x <= coverage.maxX, end.y <= coverage.maxY else { return false }
        if through != nil && !coverage.contains(end) { return false }
    }
    // A changes crop retains full tile hashes for the next comparison. Do
    // not let those hashes authorize input outside the delivered image.
    let digestBounds = partial == nil ? full : coverage
    return withExtendedLifetime(data) {
        for row in y0...y1 {
            for col in x0...x1 {
                let i = row * ((w + tileEdge - 1) / tileEdge) + col
                let pixels = CGRect(x: col * tileEdge, y: row * tileEdge, width: tileEdge, height: tileEdge)
                    .intersection(digestBounds)
                let expected: String
                if let partial, let value = partial[String(i)] { expected = value }
                else if partial == nil, let tiles, i < tiles.count { expected = tiles[i] }
                else { return false }
                guard !pixels.isEmpty,
                      tileDigest(bytes, stride: stride, bpp: bpp, pixels: pixels) == expected else { return false }
            }
        }
        return true
    }
}

// Each invocation owns an immutable provider snapshot. Only the two completed
// row ranges are shared and they are published under lock in source order.
private final class WindowTileRows: @unchecked Sendable {
    typealias Entry = (index: Int, area: CGRect, digest: String)
    private let snapshot: CFData
    private let lock = NSLock()
    private var halves: [[Entry]] = [[], []]

    init(_ snapshot: CFData) { self.snapshot = snapshot }

    func read(_ rect: CGRect, width: Int, stride: Int, bpp: Int) -> [Entry] {
        let columns = (width + tileEdge - 1) / tileEdge
        let x0 = Int(rect.minX) / tileEdge, x1 = (Int(ceil(rect.maxX)) + tileEdge - 1) / tileEdge
        let y0 = Int(rect.minY) / tileEdge, y1 = (Int(ceil(rect.maxY)) + tileEdge - 1) / tileEdge
        let band: @Sendable (Range<Int>) -> [Entry] = { rows in
            guard let bytes = CFDataGetBytePtr(self.snapshot) else { fail("CAPTURE_FAILED") }
            var result: [Entry] = []
            result.reserveCapacity(rows.count * (x1 - x0))
            for y in rows {
                for x in x0..<x1 {
                    let area = CGRect(x: x * tileEdge, y: y * tileEdge, width: tileEdge, height: tileEdge)
                        .intersection(rect)
                    let digest = tileDigest(bytes, stride: stride, bpp: bpp, pixels: area)
                    result.append((y * columns + x, area, digest))
                }
            }
            return result
        }
        // A small view should not start another worker. For larger windows,
        // bound the work to two lanes, even on a many-core machine.
        guard rect.width * rect.height >= 2_000_000, y1 - y0 > 1 else { return band(y0..<y1) }
        let middle = (y0 + y1) / 2
        DispatchQueue.concurrentPerform(iterations: 2) { i in
            let values = band(i == 0 ? y0..<middle : middle..<y1)
            self.lock.withLock { self.halves[i] = values }
        }
        return halves[0] + halves[1]
    }
}

// This code processes only an already authorized window. Hash source pixels
// before resizing so that a one-pixel state change survives the comparison.
func windowEvidence(_ image:CGImage, view:String, geometry:String, previous:[String:Any]?,
                    region:[String:Int]?, windowLimit:Int=1536, query:String?=nil, guardPointer:Bool=false) -> ([String:Any], CGImage?) {
 let w=image.width, h=image.height, stride=image.bytesPerRow, bpp=image.bitsPerPixel/8
 guard w>0, h>0, w<=16384, h<=16384, w*h<=20_000_000, bpp>0, bpp<=8,
       bpp*8==image.bitsPerPixel, stride>=w*bpp else {fail("CAPTURE_FAILED")}
 let full=CGRect(x:0,y:0,width:w,height:h)
 let format=bitmapFormat(image)
 let matching = previous?["geometry"] as? String == geometry && previous?["format"] as? String == format
             && previous?["w"] as? Int == w && previous?["h"] as? Int == h
 let old = matching ? previous?["tiles"] as? [String] : nil
 var rect=full
 var labelRect:[String:Int]?
 if view=="locate" {
  guard let query else {return (["view":view,"match":"unavailable"],nil)}
  switch findWindowLabel(image,query:query) {
  case .unique(let label):
   labelRect=["x":Int(label.minX),"y":Int(label.minY),"width":Int(label.width),"height":Int(label.height)]
   rect=labelContext(label,within:full)
  case .ambiguous:return (["view":view,"match":"ambiguous"],nil)
  case .missing:return (["view":view,"match":"missing"],nil)
  case .unavailable:return (["view":view,"match":"unavailable"],nil)
  }
 }
 if view=="region" {
  guard matching, let r=region, let x=r["x"], let y=r["y"], let width=r["width"], let height=r["height"],
        x>=0, x<w, y>=0, y<h, width>0, height>0, width<=w-x, height<=h-y else {fail("STALE_OBSERVATION")}
  rect=CGRect(x:x,y:y,width:width,height:height)
 }
 var tiles=[String](), changed=CGRect.null
 var partial=[String:String]()
 let detail = view=="region" || view=="locate"
 // A detail read says nothing about changes outside the selected rectangle.
 // Keep its transform for nested crops, without promoting it to a full baseline.
 if !detail || guardPointer {
  guard !rect.isEmpty, full.contains(rect), let data=image.dataProvider?.data,
        CFDataGetLength(data)/h >= stride else {fail("CAPTURE_FAILED")}
  let proof = withExtendedLifetime(data) {
   WindowTileRows(data).read(rect, width:w, stride:stride, bpp:bpp)
  }
  for entry in proof {
   if detail {
    partial[String(entry.index)] = entry.digest
   } else {
    if let old, entry.index < old.count, old[entry.index] != entry.digest {
     changed = changed.union(entry.area)
    }
    tiles.append(entry.digest)
   }
  }
 }
 var signature:[String:Any]=["w":w,"h":h,"format":format,"geometry":geometry,"tiles":tiles]
 if !partial.isEmpty { signature["partial"]=partial }
 var result:[String:Any]=["signature":signature,"sourceWidth":w,"sourceHeight":h,"view":view]
 if let labelRect {result["match"]="unique";result["labelRect"]=labelRect}
 if view=="changes" {
  if old?.count==tiles.count {
   result["changed"] = !changed.isNull
   if changed.isNull {return (result,nil)}
   rect=contextForChange(changed,in:full)
   result["changedRect"]=["x":Int(changed.minX),"y":Int(changed.minY),
                          "width":Int(changed.width),"height":Int(changed.height)]
  } else {
   // No compatible, fresh baseline. A small overview fits the same budget.
   result["view"]="overview"
   result["baselineReset"]=true
  }
 }
 if rect != full || view=="region" {
  let crop = ["x":Int(rect.minX),"y":Int(rect.minY),"width":Int(rect.width),"height":Int(rect.height)]
  result["sourceRect"]=crop
  if guardPointer {
   signature["crop"]=crop
   result["signature"]=signature
  }
 }
 guard let cropped=image.cropping(to:rect) else {fail("CAPTURE_FAILED")}
 let maxEdge=view=="window" && [512,1024,1536].contains(windowLimit) ? windowLimit : 512
 let scale=CGFloat(maxEdge)/max(rect.width,rect.height)
 if scale>=1 {return (result,cropped)}
 let width=max(1,Int((rect.width*scale).rounded())), height=max(1,Int((rect.height*scale).rounded()))
 guard let context=CGContext(data:nil,width:width,height:height,bitsPerComponent:8,bytesPerRow:0,
       space:CGColorSpaceCreateDeviceRGB(),bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue) else {fail("CAPTURE_FAILED")}
 context.interpolationQuality = .high
 context.draw(cropped,in:CGRect(x:0,y:0,width:width,height:height))
 guard let resized=context.makeImage() else {fail("CAPTURE_FAILED")}
 return (result,resized)
}

// Ordinary callers use EOF framing as before:
// let raw=FileHandle.standardInput.readDataToEndOfFile()
// Bounded input commands keep stdin open as a cancellation lease.
func readNativeRequest()->([String:Any],Bool) {
 var bytes=Data(), block=[UInt8](repeating:0,count:4096)
 while bytes.count<=1_048_576 {
  let count=Darwin.read(STDIN_FILENO,&block,block.count)
  if count<0 && errno==EINTR {continue}
  if count<0 {break}
  if count>0 {bytes.append(contentsOf:block.prefix(count))}
  if block.prefix(count).contains(10),let end=bytes.firstIndex(of:10),
     let row=(try? JSONSerialization.jsonObject(with:bytes.prefix(upTo:end))) as? [String:Any],
     (row["action"] as? String=="game" || row["inputLease"] as? Bool == true) {
   return (row,end==bytes.count-1)
  }
  if count==0 {
   if let row=(try? JSONSerialization.jsonObject(with:bytes)) as? [String:Any] {return (row,false)}
   break
  }
 }
 fail("INVALID_INPUT")
}

// MARK: - Game scope
let javaGameIdentity="dev.momo.minecraft.java"

func gameDigest(_ fields:[String])->String {
 Data(SHA256.hash(data:Data(fields.joined(separator:"\0").utf8))).base64EncodedString()
}

func minecraftBundle(name:String,title:String,executable:String,bundle:String)->String? {
 let owner=name.lowercased(),identifier=bundle.lowercased()
 guard title.utf8.count<=256,title.rangeOfCharacter(from:.controlCharacters.union(.newlines))==nil,
       !title.lowercased().contains("launcher"), !title.contains("启动器"), !title.contains("ランチャー"),
       title.range(of:#"^Minecraft\*? [0-9][a-zA-Z0-9.+_-]{0,47}\*?( - .+)?$"#,options:.regularExpression) != nil,
       executable.hasPrefix("/"),!identifier.contains("launcher") else {return nil}
 let path=URL(fileURLWithPath:executable)
 let clientIDs=["com.mojang.minecraft","net.minecraft.client","com.mojang.minecraft.client"]
 let clientName=owner=="minecraft" || owner=="minecraft client"
 if path.lastPathComponent=="java" && path.deletingLastPathComponent().lastPathComponent=="bin" {
  // Older AWT clients use the Java entry class as the window owner. Only
  // accept that generic name with the matching OpenJDK command-line bundle.
  if owner=="main" {return identifier=="net.java.openjdk.cmd" ? bundle : nil}
  guard owner=="java" || clientName else {return nil}
  if bundle.isEmpty {return javaGameIdentity}
  guard clientIDs.contains(identifier) || ["net.java.openjdk.","com.oracle.java.","org.openjdk.","org.eclipse.temurin."].contains(where:identifier.hasPrefix)
    else {return nil}
  return bundle
 }
 guard clientName,clientIDs.contains(identifier),path.lastPathComponent=="Minecraft" else {return nil}
 return bundle
}

struct GameBinding:Equatable {
 let bundle:String
 let path:String
 let instance:String
}

func processExecutable(_ pid:pid_t)->String? {
 var bytes=[CChar](repeating:0,count:Int(MAXPATHLEN)*4)
 let count=proc_pidpath(pid,&bytes,UInt32(bytes.count))
 guard count>0, count<bytes.count,let value=String(validatingCString:bytes),value.hasPrefix("/") else {return nil}
 return URL(fileURLWithPath:value).resolvingSymlinksInPath().standardizedFileURL.path
}

func gameBinding(_ w:[String:Any])->GameBinding? {
 guard let id=w[kCGWindowNumber as String] as? Int,id>0,
       let owner=w[kCGWindowOwnerPID as String] as? Int, let pid=pid_t(exactly:owner),pid>0,
       let name=w[kCGWindowOwnerName as String] as? String,
       let title=w[kCGWindowName as String] as? String,title.hasPrefix("Minecraft"),
       let app=NSRunningApplication(processIdentifier:pid),!app.isTerminated,
       let executable=processExecutable(pid),
       let identity=minecraftBundle(name:name,title:title,executable:executable,bundle:app.bundleIdentifier ?? "") else {return nil}
 guard let stamp=gameInstance(id,pid,identity,executable) else {return nil}
 return GameBinding(bundle:identity,path:executable,instance:stamp)
}

func gameInstance(_ id:Int,_ pid:pid_t,_ identity:String,_ executable:String)->String? {
 var info=proc_bsdinfo()
 let size=Int32(MemoryLayout<proc_bsdinfo>.size)
 guard proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,size)==size,info.pbi_uid==getuid(),
       info.pbi_pid==UInt32(pid),info.pbi_start_tvsec>0 else {return nil}
 return gameDigest([String(id),String(pid),identity,executable,String(info.pbi_start_tvsec),String(info.pbi_start_tvusec)])
}

func gameAllows(action:String,view:String?) -> Bool {
 switch action {
 case "targets","game":return view==nil
 case "observe":return ["status","overview","window","changes","region"].contains(view ?? "window")
 default:return false
 }
}

func gameCursorCentered(_ bounds:CGRect,_ point:CGPoint)->Bool {
 // GLFW centres on the content, below the title bar in windowed mode.
 // The pointer position by itself is not evidence of cursor capture.
 let dy=point.y-bounds.midY
 return bounds.contains(point) && abs(point.x-bounds.midX)<=2 && (abs(dy)<=2 || abs(dy-14)<=3)
}

struct GameActivity {
 let counters:[UInt32]
 let idle:Bool
 let centered:Bool
 let active:Bool
}

// The player may still be switching back from chat. Wait for focus and
// settled input only. No screenshots, event posting or activation in this loop.
func waitForGameFocus(sample:()->GameActivity, now:()->UInt64, pause:()->Void) {
 let start=now()
 while now()-start<2_400_000_000 {
  let state=sample()
  if state.active && state.centered && state.idle {return}
  pause()
 }
}

func gameActivity(_ bounds:CGRect,_ pid:pid_t)->GameActivity {
 // Only aggregate physical event counts and base key state, never key text.
 let events:[CGEventType]=[.keyDown,.keyUp,.flagsChanged,.mouseMoved,.scrollWheel,
                           .leftMouseDown,.leftMouseUp,.rightMouseDown,.rightMouseUp,
                           .otherMouseDown,.otherMouseUp,.leftMouseDragged,.rightMouseDragged,.otherMouseDragged]
 let hid=CGEventSourceStateID.hidSystemState
 let counts=events.map{CGEventSource.counterForEventType(hid,eventType:$0)}
 let modifiers:CGEventFlags=[.maskControl,.maskShift,.maskAlternate,.maskCommand,.maskSecondaryFn]
 let keys:[CGKeyCode]=[0,1,2,13,49]
 let buttons:[CGMouseButton]=[.left,.right,.center]
 let idle=counts.contains(where:{$0 != 0})
       && zip(events,counts).allSatisfy{kind,count in count==0 || CGEventSource.secondsSinceLastEventType(hid,eventType:kind)>=0.25}
       && CGEventSource.flagsState(hid).intersection(modifiers).isEmpty
       && keys.allSatisfy{!CGEventSource.keyState(hid,key:$0)}
       && buttons.allSatisfy{!CGEventSource.buttonState(hid,button:$0)}
 let centered=CGEvent(source:nil).map{gameCursorCentered(bounds,$0.location)} ?? false
 return GameActivity(counters:counts,idle:idle,centered:centered,
                     active:NSRunningApplication(processIdentifier:pid)?.isActive==true)
}

// Check a small patch for the four arms of an inverted crosshair. Text, a
// centre point, or one straight edge must not count as gameplay evidence.
func gameCrosshair(_ image:CGImage,bounds:CGRect)->Bool {
 guard bounds.width>=160,bounds.height>=100,image.width<=16384,image.height<=16384,
       image.width*image.height<=20_000_000 else {return false}
 let scale=CGFloat(image.width)/bounds.width
 guard scale>=0.5,scale<=4,abs(CGFloat(image.height)-bounds.height*scale)<=2 else {return false}
 let side=160
 let area=CGRect(x:image.width/2-side/2,y:image.height/2-side/2,width:side,height:side)
 guard let patch=image.cropping(to:area),patch.width==side,patch.height==side else {return false}
 var gray=[UInt8](repeating:0,count:side*side)
 return gray.withUnsafeMutableBytes { memory in
  guard let ctx=CGContext(data:memory.baseAddress,width:side,height:side,bitsPerComponent:8,bytesPerRow:side,
                          space:CGColorSpaceCreateDeviceGray(),bitmapInfo:CGImageAlphaInfo.none.rawValue) else {return false}
  ctx.draw(patch,in:CGRect(x:0,y:0,width:side,height:side))
  func value(_ x:Int,_ y:Int)->Int {Int(memory[y*side+x])}
  // A crosshair can remain visible when the player is inside a block.
  // Sample outside both possible crosshair positions. Leave the image
  // available for explanation, but decline movement in near darkness.
  var visible=0
  for y in stride(from:6,to:side-6,by:8) {
   for x in stride(from:6,to:side-6,by:8) where abs(x-side/2)>16 {
    if value(x,y)>=24 {visible+=1}
   }
  }
  guard visible>=32 else {return false}
  func arm(_ x:Int,_ y:Int,_ dx:Int,_ dy:Int,_ unit:Int)->Bool {
   var hits=0
   for i in 1...4 {
    let u=x+dx*i*unit,v=y+dy*i*unit
    let a=value(u+dy*unit,v+dx*unit),b=value(u-dy*unit,v-dx*unit),mid=value(u,v)
    if abs(mid-a)>=26 && abs(mid-b)>=26 && abs(a-b)<=40 && abs(2*mid+a+b-510)<120 {hits+=1}
   }
   let tip=value(x+dx*4*unit,y+dy*4*unit)
   let outside=value(x+dx*5*unit,y+dy*5*unit)
   return hits>=3 && abs(tip-outside)>=22
  }
  let shifts=[0,Int((14*scale).rounded())]
  for offset in shifts {
   for unit in 1...min(8,(side/2-1-offset)/6) {
    for x in (side/2-unit)...(side/2+unit) {
     for y in (side/2+offset-unit)...(side/2+offset+unit) {
      if arm(x,y,1,0,unit) && arm(x,y,-1,0,unit) && arm(x,y,0,-1,unit) && arm(x,y,0,1,unit) {return true}
     }
    }
   }
  }
  return false
 }
}

func gameStamp(_ instant:UInt64,_ geometry:String,_ instance:String,_ title:String,
               _ counts:[UInt32],_ armed:Bool)->String {
 let fields=[geometry,instance,title,String(instant),armed ? "active":"inactive"]+counts.map{String($0)}
 return String(instant)+":"+gameDigest(fields)
}

func gameObservationFailure(_ stamp:String,instant:UInt64,now:UInt64,geometry:String,instance:String,
                            title:String,activity:GameActivity)->String? {
 guard now>=instant,now-instant<=15_000_000_000 else {return "STALE_OBSERVATION"}
 guard activity.active else {return "TARGET_NOT_FOREGROUND"}
 guard activity.idle else {return "GAME_INPUT_INTERRUPTED"}
 guard activity.centered else {return "GAME_CURSOR_UNLOCKED"}
 guard stamp==gameStamp(instant,geometry,instance,title,activity.counters,true) else {return "STALE_OBSERVATION"}
 return nil
}

func gameInteger(_ value:Any?)->Int? {
 guard let number=value as? NSNumber,CFGetTypeID(number)==CFNumberGetTypeID(),
       !["d","f"].contains(String(cString:number.objCType)) else {return nil}
 return value as? Int
}

struct GamePulse {
 let movement:CGKeyCode?
 let jump:Bool
 let dx:Int
 let dy:Int
 let duration:Int
 var keys:[CGKeyCode] { (movement.map{[$0]} ?? []) + (jump ? [49] : []) }

 init?(_ request:[String:Any]) {
  let directions:[String:CGKeyCode]=["forward":13,"back":1,"left":0,"right":2]
  let keys:Set<String>=["action","purpose","windowId","ownerPid","bundleId","path","gameInstance",
                        "expectedBounds","expectedGeometry","movement","jump","dx","dy","durationMs"]
  guard Set(request.keys)==keys,request["action"] as? String=="game",request["purpose"] as? String=="minecraft",
        let owner=gameInteger(request["ownerPid"]),owner>0,pid_t(exactly:owner) != nil,
        let window=gameInteger(request["windowId"]),window>0,UInt32(exactly:window) != nil,
        let bounds=request["expectedBounds"] as? [String:Double],bounds.count==4,
        request["expectedGeometry"] is String,request["gameInstance"] is String,
        let name=request["movement"] as? String,name=="none" || directions[name] != nil,
        let jump=request["jump"] as? NSNumber,CFGetTypeID(jump)==CFBooleanGetTypeID(),
        let dx=gameInteger(request["dx"]),(-240...240).contains(dx),
        let dy=gameInteger(request["dy"]),(-120...120).contains(dy),
        let duration=gameInteger(request["durationMs"]),(80...900).contains(duration),
        name != "none" || jump.boolValue || dx != 0 || dy != 0 else {return nil}
  self.movement=directions[name]
  self.jump=jump.boolValue
  self.dx=dx
  self.dy=dy
  self.duration=duration
 }
}

protocol GameDriver {
 var now:UInt64 {get}
 func blocked()->String?
 func down(_ key:CGKeyCode)->Bool
 func up(_ key:CGKeyCode)
 func look(_ x:Int,_ y:Int)->Bool
 func wait(_ milliseconds:Int)
}

// Median cumulative travel every 5% of elapsed time across 599 horizontal
// turns (see docs/development/minecraft-and-window-observations.md). Apply
// this shape to a requested relative look, never to a world-space angle.
private let turnTravel:[Double] = [
 0, 0.00820, 0.02567, 0.05755, 0.10224, 0.16408, 0.23416,
 0.31494, 0.39749, 0.47487, 0.55241, 0.63082, 0.69817, 0.76697,
 0.82288, 0.87323, 0.91972, 0.95564, 0.98003, 0.99354, 1
]

func turnProgress(elapsed:Int,duration:Int)->Double {
 guard elapsed>0 else {return 0}
 guard elapsed<duration else {return 1}
 let t=Double(elapsed)*Double(turnTravel.count-1)/Double(duration)
 let i=Int(t)
 return turnTravel[i]+(turnTravel[i+1]-turnTravel[i])*(t-Double(i))
}

// This is the entire movement surface. No text, modifiers, mouse buttons,
// focus changes, persistent command queue or dynamic key codes are accepted.
func playPulse(_ pulse:GamePulse,_ driver:GameDriver)->String? {
 var held=[CGKeyCode]()
 defer {for key in held.reversed() {driver.up(key)}}
 // Several Java clients lose the jump when both keys arrive in the same
 // input sample. Lead with movement while keeping the original deadline.
 let step=12, jumpHold=96
 let lead=pulse.movement == nil ? 0 : min(60,max(step,pulse.duration-jumpHold))
 var jumpAt:Int?=pulse.jump ? lead : nil
 var releaseAt:Int?
 if let key=pulse.movement {
  if let reason=driver.blocked() {return reason}
  guard driver.down(key) else {return "EVENT_FAILED"}
  held.append(key)
 }
 let start=driver.now
 var previous=start, emittedX=0,emittedY=0
 while true {
  if let reason=driver.blocked() {return reason}
  let now=driver.now
  guard now>=previous,now-previous<=80_000_000 else {return "GAME_INPUT_INTERRUPTED"}
  previous=now
  let elapsed=min(pulse.duration,Int((now-start)/1_000_000))
  if let due=jumpAt,elapsed>=due {
   guard elapsed<pulse.duration else {return "GAME_INPUT_INTERRUPTED"}
   guard driver.down(49) else {return "EVENT_FAILED"}
   held.append(49)
   jumpAt=nil
   releaseAt=min(pulse.duration,elapsed+jumpHold)
  }
  if let due=releaseAt,elapsed>=due {
   driver.up(held.removeLast())
   releaseAt=nil
  }
  // Round cumulative displacement, so missed frames or tiny negative deltas
  // cannot drop part of a turn or introduce drift at the end of the move.
  let progress=turnProgress(elapsed:elapsed,duration:pulse.duration)
  let x=Int((Double(pulse.dx)*progress).rounded()),y=Int((Double(pulse.dy)*progress).rounded())
  if x != emittedX || y != emittedY {
   guard driver.look(x-emittedX,y-emittedY) else {return "EVENT_FAILED"}
   emittedX=x;emittedY=y
  }
  if elapsed>=pulse.duration {return nil}
  let next=jumpAt ?? releaseAt ?? pulse.duration
  driver.wait(min(step,next-elapsed))
 }
}

// The one-shot release helper receives only key state transitions from its
// parent. An absent parent, closed pipe or overdue heartbeat triggers key-up.
func gameWatch(_ pulse:GamePulse,receive:(Int)->UInt8?,release:(CGKeyCode)->Void) {
 var armed=Set<CGKeyCode>()
 defer {for key in armed {release(key)}}
 let start=DispatchTime.now().uptimeNanoseconds
 while DispatchTime.now().uptimeNanoseconds-start<1_600_000_000 {
  guard let message=receive(armed.isEmpty ? 400 : 130) else {return}
  if message==0 {continue}
  let key=CGKeyCode(message & 63)
  guard pulse.keys.contains(key) else {return}
  switch message & 192 {
  case 128: armed.insert(key)
  case 64: armed.remove(key)
  default:return
  }
 }
}

func gamePipeReady(_ fd:Int32,_ timeout:Int)->Int32 {
 var channel=pollfd(fd:fd,events:Int16(POLLIN|POLLHUP|POLLERR),revents:0)
 return poll(&channel,1,Int32(timeout))
}

func gameReadByte(_ fd:Int32,_ timeout:Int)->UInt8? {
 var byte:UInt8=0
 guard gamePipeReady(fd,timeout)==1,Darwin.read(fd,&byte,1)==1 else {return nil}
 return byte
}

func gameWriteByte(_ fd:Int32,_ value:UInt8)->Bool {
 var byte=value
 return Darwin.write(fd,&byte,1)==1
}

final class GameLease {
 private let lock=NSLock()
 private var cancelled=false
 private var signals=[DispatchSourceSignal]()
 init() {
  signal(SIGPIPE,SIG_IGN)
  for number in [SIGTERM,SIGINT,SIGHUP] {
   let source=DispatchSource.makeSignalSource(signal:number,queue:.global(qos:.userInitiated))
   source.setEventHandler{[weak self] in self?.stop()}
   source.resume()
   signal(number,SIG_IGN)
   signals.append(source)
  }
 }
 func stop() {lock.lock();cancelled=true;lock.unlock()}
 func open(_ wait:Int=0)->Bool {
  guard gamePipeReady(STDIN_FILENO,wait)==0 else {return false}
  lock.lock();defer {lock.unlock()}
  return !cancelled
 }
}

final class GameWatchChannel {
 private let task=Process()
 private let pipe=Pipe()
 private let ready=Pipe()
 init?(_ request:[String:Any]) {
  guard let executable=processExecutable(getpid()),let encoded=try? JSONSerialization.data(withJSONObject:request) else {return nil}
  task.executableURL=URL(fileURLWithPath:executable)
  task.arguments=["--release-game-keys"]
  task.standardInput=pipe
  task.standardOutput=ready
  task.standardError=FileHandle.nullDevice
  do {
   try task.run()
   try pipe.fileHandleForWriting.write(contentsOf:encoded+Data([10]))
   guard gameReadByte(ready.fileHandleForReading.fileDescriptor,900)==1 else {finish();return nil}
  } catch {finish();return nil}
 }
 func send(_ byte:UInt8)->Bool {
  task.isRunning && gameWriteByte(pipe.fileHandleForWriting.fileDescriptor,byte)
 }
 func finish() {
  try? pipe.fileHandleForWriting.close()
  if task.isRunning {task.waitUntilExit()}
 }
}

// Ordinary windows only. Keep independently negotiated capabilities apart
// from target metadata, system grants and the game's separate protocol.
func windowProtocols() -> [String: Int] {
    var result = [
        "readSessionProtocol": 1,
        "observationProtocol": 1,
        "locateProtocol": 1,
        "controlProtocol": 1,
        "inputProtocol": 1,
        "pointerProtocol": 1,
        "horizontalScrollProtocol": 1,
        "textSelectionProtocol": 1,
        "fieldTraversalProtocol": 2,
        "actionSpeedProtocol": 1,
        "pointProtocol": 1,
        "guideProtocol": 1,
        "guidePathProtocol": 1,
        "guideAckProtocol": 1,
    ]
    if #available(macOS 14.2, *) {
        result["liveWindowProtocol"] = 1
        result["changeWaitProtocol"] = 1
    }
    return result
}

// MARK: - Native command
if CommandLine.arguments.dropFirst().elementsEqual(["--window-reads"]) {
    Task { @MainActor in await serveWindowReads() }
    dispatchMain()
}
let (input,openInputChannel)=readNativeRequest()
guard let action=input["action"] as? String else { fail("INVALID_INPUT") }
if action == "foreground" {
    guard !openInputChannel, let query = ForegroundQuery(input) else { fail("ACTION_DENIED") }
    Task { @MainActor in
        do {
            output(try await foregroundSelection(query))
            exit(0)
        } catch { fail("FOCUSED_WINDOW_UNAVAILABLE") }
    }
    dispatchMain()
}
if input["foreground"] != nil && action != "observe" { fail("ACTION_DENIED") }
let gamePurpose=input["purpose"] as? String=="minecraft"
if input["purpose"] != nil && (!gamePurpose || !gameAllows(action:action,view:input["view"] as? String)) {fail("ACTION_DENIED")}
if gamePurpose && input["view"] != nil && !(input["view"] is String) {fail("ACTION_DENIED")}
if action=="game" && !gamePurpose {fail("ACTION_DENIED")}
if action=="game" && GamePulse(input)==nil {fail("ACTION_DENIED")}
if action=="game" && !openInputChannel {fail("GAME_INPUT_INTERRUPTED")}
if gamePurpose && action != "targets" && !CGPreflightScreenCaptureAccess() {fail("SCREEN_PERMISSION_REQUIRED")}
if action=="game" && (!AXIsProcessTrusted() || !CGPreflightPostEventAccess()) {fail("INPUT_PERMISSION_REQUIRED")}
func windows()->[[String:Any]] { CGWindowListCopyWindowInfo([.optionOnScreenOnly,.excludeDesktopElements],kCGNullWindowID) as? [[String:Any]] ?? [] }
// For an existing binding, ask the window server about that one window ID.
// CGWindowListCreateDescriptionFromArray requires raw IDs, not CFNumbers.
func selectedWindow(_ id:Int,_ owner:Int)->[String:Any]? {
 guard id>0,UInt32(exactly:id) != nil,owner>0 else {return nil}
 var number=UnsafeRawPointer(bitPattern:id)
 guard let ids=CFArrayCreate(nil,&number,1,nil),
       let rows=CGWindowListCreateDescriptionFromArray(ids) as? [[String:Any]] else {return nil}
 return rows.first(where:{
  ($0[kCGWindowNumber as String] as? Int)==id && ($0[kCGWindowOwnerPID as String] as? Int)==owner &&
  ($0[kCGWindowLayer as String] as? Int)==0 && ($0[kCGWindowIsOnscreen as String] as? Bool)==true
 })
}
func rect(_ w:[String:Any])->CGRect { var r=CGRect.zero; if let b=w[kCGWindowBounds as String] as? NSDictionary { _ = CGRectMakeWithDictionaryRepresentation(b,&r) }; return r }
func title(_ window:AXUIElement)->String? {
 var value:CFTypeRef?
 guard AXUIElementCopyAttributeValue(window,kAXTitleAttribute as CFString,&value) == .success else {return nil}
 return value as? String
}
func matchesTitle(_ accessibility:String?,_ visible:String)->Bool {
 guard let accessibility else {return false}
 // Chromium appends its application/profile to the accessibility window title.
 return accessibility==visible || (!visible.isEmpty && accessibility.hasPrefix(visible+" - "))
}
func output(_ value:[String:Any]) { let d=try! JSONSerialization.data(withJSONObject:value);print(String(data:d,encoding:.utf8)!) }
// This method is wired only to the trusted desktop setup and settings UI.
if action=="permissions" {
 if let kind = input["kind"] as? String {
  switch kind {
  case "screen":
   if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
  case "input":
   let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
   _ = AXIsProcessTrustedWithOptions(options)
  default: fail("INVALID_INPUT")
  }
  if (kind == "screen" && !CGPreflightScreenCaptureAccess()) || (kind == "input" && !AXIsProcessTrusted()) {
   let pane = kind == "input" ? "Privacy_Accessibility" : "Privacy_ScreenCapture"
   if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?" + pane) {
    NSWorkspace.shared.open(url)
   }
  }
 }
 let applications = NSWorkspace.shared.runningApplications.compactMap { app -> [String:String]? in
  guard let id = app.bundleIdentifier, let name = app.localizedName, app.activationPolicy == .regular else { return nil }
  return ["bundleId":id,"name":name]
 }
 output(["screenPermission":CGPreflightScreenCaptureAccess(),"inputPermission":AXIsProcessTrusted(),"applications":applications])
 exit(0)
}
if action=="targets" {
 let rows:[[String:Any]]
 if input["windowId"] != nil || input["ownerPid"] != nil {
  guard let id=input["windowId"] as? Int,let owner=input["ownerPid"] as? Int else {fail("INVALID_TARGET")}
  rows=selectedWindow(id,owner).map{[$0]} ?? []
 } else {rows=windows()}
 if gamePurpose {
  let targets=rows.compactMap { w -> [String:Any]? in
   guard (w[kCGWindowLayer as String] as? Int)==0,let game=gameBinding(w) else {return nil}
   let r=rect(w)
   guard r.width>=160,r.height>=100 else {return nil}
   return ["windowId":w[kCGWindowNumber as String] as? Int ?? 0,"ownerPid":w[kCGWindowOwnerPID as String] as? Int ?? 0,
           "name":w[kCGWindowOwnerName as String] as? String ?? "","title":w[kCGWindowName as String] as? String ?? "",
           "bounds":["x":r.minX,"y":r.minY,"width":r.width,"height":r.height],
           "bundleId":game.bundle,"path":game.path,"gameInstance":game.instance]
  }
  output(["gameInputProtocol":1,"observationProtocol":1,"targets":targets,
          "screenPermission":CGPreflightScreenCaptureAccess(),"inputPermission":AXIsProcessTrusted() && CGPreflightPostEventAccess()])
  exit(0)
 }
 var catalog: [String: Any] = windowProtocols()
 catalog["screenPermission"] = CGPreflightScreenCaptureAccess()
 catalog["inputPermission"] = AXIsProcessTrusted()
 catalog["targets"] = rows.filter { ($0[kCGWindowLayer as String] as? Int) == 0 }.map { row in
    let r = rect(row)
    let owner = row[kCGWindowOwnerPID as String] as? Int ?? 0
    let app = NSRunningApplication(processIdentifier: pid_t(owner))
    return [
        "bundleId": app?.bundleIdentifier ?? "",
        "path": app?.bundleURL?.resolvingSymlinksInPath().path ?? "",
        "windowId": row[kCGWindowNumber as String] as? Int ?? 0, "ownerPid": owner,
        "name": row[kCGWindowOwnerName as String] as? String ?? "",
        "title": row[kCGWindowName as String] as? String ?? "",
        "bounds": ["x": r.minX, "y": r.minY, "width": r.width, "height": r.height],
    ] as [String: Any]
 }
 output(catalog)
 exit(0)
}
// Read the composited display, with the same occlusion/layering the player sees.
// Input authorization remains exclusively in the window-bound path below.
if action=="screen" {
 guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
 guard let path=input["output"] as? String else { fail("OUTPUT_REQUIRED") }
 let cursor=CGEvent(source:nil)?.location ?? CGPoint.zero
 var ids=[CGDirectDisplayID](repeating:0,count:32);var count:UInt32=0
 guard CGGetActiveDisplayList(32,&ids,&count) == .success, count>0 else {fail("CAPTURE_FAILED")}
 let display=ids.prefix(Int(count)).first(where:{CGDisplayBounds($0).contains(cursor)}) ?? CGMainDisplayID()
 let area=CGDisplayBounds(display)
 let blocked = Set((input["blocked"] as? [String] ?? []).map { $0.lowercased() })
 if !blocked.isEmpty {
  // An inclusion filter excludes even applications opened after enumeration.
  // Never fall back to composited desktop pixels with an active blocklist.
  Task { @MainActor in
   do {
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let selected = content.displays.first(where: { $0.displayID == display }) else { fail("CAPTURE_FAILED") }
    let allowed = content.applications.filter { !$0.bundleIdentifier.isEmpty && !blocked.contains($0.bundleIdentifier.lowercased()) }
    guard !allowed.isEmpty else { fail("CAPTURE_FAILED") }
    let filter = SCContentFilter(display: selected, including: allowed, exceptingWindows: [])
    let config = SCStreamConfiguration()
    config.width = CGDisplayPixelsWide(display)
    config.height = CGDisplayPixelsHigh(display)
    config.showsCursor = false
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    guard let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else { fail("CAPTURE_FAILED") }
    try data.write(to: URL(fileURLWithPath: path))
    output(["source":"Desktop","displayId":display]);exit(0)
   } catch { fail("CAPTURE_FAILED") }
  }
  dispatchMain()
 }
 let region="\(Int(area.minX)),\(Int(area.minY)),\(Int(area.width)),\(Int(area.height))"
 let p=Process();p.executableURL=URL(fileURLWithPath:"/usr/sbin/screencapture");p.arguments=["-x","-R",region,path]
 try p.run();p.waitUntilExit();if p.terminationStatus != 0 {fail("CAPTURE_FAILED")}
 output(["source":"Desktop","displayId":display]);exit(0)
}
func liveGeometry(_ bounds:CGRect)->String? {
 var displays=[CGDirectDisplayID](repeating:0,count:32), count:UInt32=0
 guard CGGetDisplaysWithRect(bounds,32,&displays,&count) == .success,count>0 else {return nil}
 var parts=[String]()
 for display in displays.prefix(Int(count)).sorted() {
  let r=CGDisplayBounds(display)
  guard let mode=CGDisplayCopyDisplayMode(display) else {return nil}
  parts.append("\(display):\(r):\(mode.pixelWidth):\(mode.pixelHeight):\(CGDisplayRotation(display))")
 }
 return "\(bounds)|"+parts.joined(separator:"|")
}
func geometryKey(_ bounds:CGRect)->String {
 guard let key=liveGeometry(bounds) else {fail("TARGET_HIDDEN")}
 return key
}
let request = WindowRequest(input)
let id = request.id, pid = request.pid
let writingControl = request.writingControl
func target(_ requireFront: Bool) -> CGRect { request.target(requireFront) }
func focusedWindow(_ row: [String:Any], _ bounds: CGRect, timeout: Float = 0.045) -> (AXUIElement?, String) {
    request.focusedWindow(row, bounds, timeout: timeout)
}
if input["waitForGame"] != nil {
 guard gamePurpose,action=="observe",input["view"] as? String=="overview",
       let flag=input["waitForGame"] as? NSNumber,CFGetTypeID(flag)==CFBooleanGetTypeID(),
       flag.boolValue else {fail("ACTION_DENIED")}
 guard AXIsProcessTrusted(),CGPreflightPostEventAccess() else {fail("INPUT_PERMISSION_REQUIRED")}
 let bounds=target(false)
 waitForGameFocus(sample:{gameActivity(bounds,pid_t(pid))},
                  now:{DispatchTime.now().uptimeNanoseconds},pause:{usleep(60_000)})
}
// Obtain a fresh binding after the wait. Only the resulting overview may
// authorize a later action, under the same checks as any other observation.
let initial=target(false)

func namedControls() -> WindowControls { request.namedControls(initial) }

if action=="observe" {
    Task { @MainActor in
        do {
            output(try await request.observe(initial))
            exit(0)
        } catch { fail("CAPTURE_FAILED") }
    }
    dispatchMain()
}

// MARK: - Game execution
// Use only process-addressed events from a private source. No cursor warp,
// activation, session-wide input, accessibility action or arbitrary key.
final class GameEvents {
 let source:CGEventSource
 let binding:GameBinding
 let ups:[CGKeyCode:CGEvent]
 let id:Int
 let pid:Int
 init?(_ pulse:GamePulse,_ binding:GameBinding,id:Int,pid:Int) {
  guard let source=CGEventSource(stateID:.privateState) else {return nil}
  source.localEventsSuppressionInterval=0
  self.id=id
  self.pid=pid
  self.source=source
  self.binding=binding
  var releases=[CGKeyCode:CGEvent]()
  for key in pulse.keys {
   guard let event=CGEvent(keyboardEventSource:source,virtualKey:key,keyDown:false) else {return nil}
   event.flags=[]
   releases[key]=event
  }
  self.ups=releases
 }
 func sameProcess()->Bool {
  processExecutable(pid_t(pid))==binding.path &&
    gameInstance(id,pid_t(pid),binding.bundle,binding.path)==binding.instance
 }
 func release(_ key:CGKeyCode)->Bool {
  // Focus or a menu may have changed. Release only the keys we armed,
  // and only to the original process instance, never a reused PID.
  guard let event=ups[key],sameProcess() else {return false}
  event.timestamp=DispatchTime.now().uptimeNanoseconds
  event.postToPid(pid_t(pid))
  return true
 }
}

func gameHit(_ window:AXUIElement,_ point:CGPoint)->Bool {
 let system=AXUIElementCreateSystemWide()
 _ = AXUIElementSetMessagingTimeout(system,0.035)
 var hit:AXUIElement?,owner:pid_t=0,parent:CFTypeRef?
 guard AXUIElementCopyElementAtPosition(system,Float(point.x),Float(point.y),&hit)==AXError.success,
       let hit,AXUIElementGetPid(hit,&owner)==AXError.success,owner==pid_t(pid) else {return false}
 _ = AXUIElementSetMessagingTimeout(hit,0.035)
 return CFEqual(hit,window) || (AXUIElementCopyAttributeValue(hit,kAXWindowAttribute as CFString,&parent)==AXError.success
                                    && parent.map{CFEqual($0,window)}==true)
}

final class NativeGameDriver:GameDriver {
 let lease:GameLease
 let events:GameEvents
 var id:Int {events.id}
 var pid:Int {events.pid}
 let stamp:String
 let instant:UInt64
 var watch:GameWatchChannel?
 private(set) var releaseFailed=false
 var now:UInt64 {DispatchTime.now().uptimeNanoseconds}
 init?(_ lease:GameLease,_ events:GameEvents,_ stamp:String) {
  guard let prefix=stamp.split(separator:":").first,let time=UInt64(prefix) else {return nil}
  self.instant=time;self.stamp=stamp;self.lease=lease;self.events=events
 }
 func blocked()->String? {
  guard lease.open(),watch?.send(0) != false else {return "GAME_INPUT_INTERRUPTED"}
  guard CGPreflightScreenCaptureAccess() else {return "SCREEN_PERMISSION_REQUIRED"}
  guard AXIsProcessTrusted(),CGPreflightPostEventAccess() else {return "INPUT_PERMISSION_REQUIRED"}
  guard let row=selectedWindow(id,pid),let title=row[kCGWindowName as String] as? String else {return "TARGET_GONE"}
  guard gameBinding(row)==events.binding else {return "APP_IDENTITY_CHANGED"}
  guard rect(row)==initial,let geometry=liveGeometry(initial) else {return "TARGET_MOVED"}
  let activity=gameActivity(initial,pid_t(pid))
  guard NSWorkspace.shared.frontmostApplication?.processIdentifier==pid_t(pid) else {return "TARGET_NOT_FOREGROUND"}
  if let failure=gameObservationFailure(stamp,instant:instant,now:now,geometry:geometry,
                                        instance:events.binding.instance,title:title,activity:activity) {return failure}
  let (window,reason)=focusedWindow(row,initial)
  guard let window else {return reason}
  guard let point=CGEvent(source:nil)?.location,gameCursorCentered(initial,point),gameHit(window,point) else {return "TARGET_WINDOW_NOT_FOCUSED"}
  // AX replies can be slow. A stop or human takeover during those calls wins.
  let after=gameActivity(initial,pid_t(pid))
  guard after.active,after.idle,after.centered,activity.counters==after.counters,
        lease.open(),watch?.send(0) != false,now-instant<=15_000_000_000 else {return "GAME_INPUT_INTERRUPTED"}
  return nil
 }
 func down(_ key:CGKeyCode)->Bool {
  guard events.ups[key] != nil,let event=CGEvent(keyboardEventSource:events.source,virtualKey:key,keyDown:true),
        lease.open(),watch?.send(128|UInt8(key))==true else {return false}
  event.flags=[]
  event.postToPid(pid_t(pid))
  return true
 }
 func up(_ key:CGKeyCode) {
  // Leave the backup armed if the primary release could not be delivered.
  if !events.release(key) || watch?.send(64|UInt8(key)) != true {releaseFailed=true}
 }
 func look(_ x:Int,_ y:Int)->Bool {
  guard let point=CGEvent(source:nil)?.location,gameCursorCentered(initial,point),
        let event=CGEvent(mouseEventSource:events.source,mouseType:.mouseMoved,mouseCursorPosition:point,mouseButton:.left),
        lease.open() else {return false}
  event.flags=[]
  event.setIntegerValueField(.mouseEventDeltaX,value:Int64(x))
  event.setIntegerValueField(.mouseEventDeltaY,value:Int64(y))
  event.postToPid(pid_t(pid))
  return true
 }
 func wait(_ milliseconds:Int) {
  if !lease.open(milliseconds) {lease.stop()}
 }
}

// A menu may have opened while inference ran. Re-read only this window,
// retaining no image or new coordinate version. No keyboard event precedes it.
func confirmGameHUD(_ driver:NativeGameDriver)->String? {
 let temp=FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
 do {
  try FileManager.default.createDirectory(at:temp,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
  defer {try? FileManager.default.removeItem(at:temp)}
  let path=temp.appendingPathComponent("check.png")
  let task=Process()
  task.executableURL=URL(fileURLWithPath:"/usr/sbin/screencapture")
  task.arguments=windowCaptureArguments(id,path.path)
  task.standardInput=FileHandle.nullDevice
  task.standardOutput=FileHandle.nullDevice
  task.standardError=FileHandle.nullDevice
  try task.run()
  let started=driver.now
  while task.isRunning {
   if !driver.lease.open(10) || driver.now-started>2_000_000_000 {
    if task.isRunning {task.terminate()}
    task.waitUntilExit()
    return "GAME_INPUT_INTERRUPTED"
   }
  }
  if let reason=driver.blocked() {return reason}
  guard task.terminationStatus==0,let source=CGImageSourceCreateWithURL(path as CFURL,nil),
        let image=CGImageSourceCreateImageAtIndex(source,0,nil) else {return "CAPTURE_FAILED"}
  return gameCrosshair(image,bounds:initial) ? nil : "GAME_CURSOR_UNLOCKED"
 } catch {return "CAPTURE_FAILED"}
}

func executeGame(_ pulse:GamePulse)->String? {
 guard let row=selectedWindow(id,pid),let binding=gameBinding(row),
       binding.instance==input["gameInstance"] as? String else {return "APP_IDENTITY_CHANGED"}
 guard let events=GameEvents(pulse,binding,id:id,pid:pid) else {return "EVENT_FAILED"}
 if CommandLine.arguments.count==2 && CommandLine.arguments[1]=="--release-game-keys" {
  // Only the same executable may arm the short-lived release watcher.
  guard let path=processExecutable(getpid()),getppid()>1,processExecutable(getppid())==path,
        CGPreflightScreenCaptureAccess(),AXIsProcessTrusted(),CGPreflightPostEventAccess() else {return "ACTION_DENIED"}
  for number in [SIGTERM,SIGINT,SIGHUP,SIGPIPE] {signal(number,SIG_IGN)}
  guard gameWriteByte(STDOUT_FILENO,1) else {return "GAME_INPUT_INTERRUPTED"}
  gameWatch(pulse,receive:{gameReadByte(STDIN_FILENO,$0)},release:{_ = events.release($0)})
  exit(0)
 }
 guard CommandLine.arguments.count==1 else {return "ACTION_DENIED"}
 let lease=GameLease()
 guard let stamp=input["expectedGeometry"] as? String,let driver=NativeGameDriver(lease,events,stamp) else {return "STALE_OBSERVATION"}
 if let reason=driver.blocked() {return reason}
 if let reason=confirmGameHUD(driver) {return reason}
 if !pulse.keys.isEmpty {
  guard let watch=GameWatchChannel(input) else {return "GAME_INPUT_INTERRUPTED"}
  driver.watch=watch
 }
 defer {driver.watch?.finish()}
 if let reason=playPulse(pulse,driver) {return reason}
 if driver.releaseFailed {return "EVENT_FAILED"}
 return driver.blocked()
}
if action=="game",let pulse=GamePulse(input) {
 if let reason=executeGame(pulse) {fail(reason)}
 output(["executed":true]);exit(0)
}
guard AXIsProcessTrusted() else { fail("INPUT_PERMISSION_REQUIRED") }
guard openInputChannel, input["inputLease"] as? Bool == true,
      let inputProof=input["inputProof"] as? [String:Any],
      let expires=input["expiresAt"] as? Double else {fail("STALE_OBSERVATION")}
let inputLease=GameLease()
guard let actionSpeed = ActionSpeed(setting:input["actionSpeed"]) else { fail("ACTION_DENIED") }
let keyboard=action=="type" || action=="key" || action=="select_text"
func checkInput(in verifiedWindow: AXUIElement? = nil) {
 guard inputLease.open(),Date().timeIntervalSince1970*1000 < expires else {fail("REVOKED")}
 guard CGPreflightScreenCaptureAccess(),let proof=request.desktopProof(initial,in:verifiedWindow) else {fail("STALE_OBSERVATION")}
 if let error=proof.failure(inputProof,keyboard:keyboard) {fail(error)}
 guard inputLease.open(),Date().timeIntervalSince1970*1000 < expires else {fail("REVOKED")}
 // A foreground change or a real keystroke during an AX call cancels the dispatch.
 if action != "focus", NSWorkspace.shared.frontmostApplication?.processIdentifier != pid_t(pid) {
  fail("TARGET_NOT_FOREGROUND")
 }
 guard proof.activity.permits(InputSample.current()) else {fail("USER_TAKEOVER")}
}
if !keyboard {checkInput()}
// Old hosts parse one result on exit. A host that negotiated the early
// receipt keeps stdin open until withdrawal and waits for exit on stop.
let earlyGuide = input["guideAckProtocol"] as? Int == 1
func acknowledgePaint() -> Bool {
    guard inputLease.open(), Date().timeIntervalSince1970*1000 < expires else { return false }
    if !earlyGuide { return true }
    do {
        try FileHandle.standardOutput.write(contentsOf: Data("{\"guideDrawn\":1}\n".utf8))
        return true
    } catch { return false }
}
func finishGuide() -> Never {
    if !earlyGuide { output(["indicated":true,"executed":false]) }
    exit(0)
}
if writingControl {
 guard let token=input["controlToken"] as? String else {fail("ACTION_DENIED")}
 let controls=namedControls()
 if action=="point" {
  guard input["checked"]==nil,input["x"]==nil,input["y"]==nil,
        case .unique(let item,let state)=controls.resolve(available:{ inputLease.open() }),
        state.token==token,state.enabled,let frame=axBounds(item) else {fail("STALE_OBSERVATION")}
  checkInput()
  let activity=InputSample.current()
  // The same short-lived observation must still be valid as the guide opens.
  let shown=MainActor.assumeIsolated { indicateControl(frame,onPaint:acknowledgePaint,stillCurrent:{
   guard inputLease.open(), Date().timeIntervalSince1970*1000 < expires,
         activity.permits(InputSample.current()), AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(),
         NSWorkspace.shared.frontmostApplication?.processIdentifier==pid_t(pid),
         let row=selectedWindow(id,pid),rect(row)==initial,
         let focused=focusedWindow(row,initial).0,CFEqual(focused,controls.window),
         axBounds(item)==frame else {return false}
   return controls.belongs(item)
  }) }
  guard shown else {fail("STALE_OBSERVATION")}
  finishGuide()
 }
 let operation:ControlOperation
 if action=="press" {
  guard input["checked"]==nil else {fail("ACTION_DENIED")}
  operation = .press
 } else {
  guard let checked=input["checked"] as? NSNumber,CFGetTypeID(checked)==CFBooleanGetTypeID()
  else {fail("ACTION_DENIED")}
  operation = .setChecked(checked.boolValue)
 }
 var reference:AXUIElement?
 var route:[Int]=[]
 var deadline:UInt64=0
 // Resolve again before dispatch. A same-title replacement or a sheet that
 // appeared during inference must not redirect a delayed input.
 func currentControl()->ControlState? {
  guard inputLease.open() else {return nil}
  if let reference {
   // Feedback is a read. Never reissue AXPress when an application settles late.
   return controls.readback(reference,path:route,available:{
    inputLease.open() && DispatchTime.now().uptimeNanoseconds < deadline
   })
  }
  guard case .unique(let item,let state)=controls.resolve(available:{inputLease.open()}),
        inputLease.open() else {return nil}
  reference=item
  route=state.path
  return state
 }
 let receipt=applyControl(operation,token:token,read:currentControl,press:{
  guard let item=reference, CFEqual(controls.window,namedControls().window) else {return false}
  // applyControl has already returned for a verified no-op checkbox.
  guard let current=controls.readback(item,path:route,available:{inputLease.open()}),
        current.token==token, operation.needsPress(current) else { return false }
  if let review=ActionReview(pid:pid_t(pid),window:controls.window).named(item,state:current) {
   fail(review.rawValue)
  }
  // AppKit may run the press animation synchronously. A timeout can arrive
  // even after the target has changed. Never issue a second AXPress.
  _ = AXUIElementSetMessagingTimeout(item,0.6)
  checkInput()
  let outcome=AXUIElementPerformAction(item,kAXPressAction as CFString)
  guard outcome == .success || outcome == .cannotComplete else {fail("EVENT_FAILED")}
  if outcome == .cannotComplete && action=="press" {fail("EVENT_FAILED")}
  deadline=DispatchTime.now().uptimeNanoseconds+500_000_000
  return true
 },keepWaiting:{
  inputLease.open(25) && DispatchTime.now().uptimeNanoseconds<deadline
 })
 guard let receipt else {fail("STALE_OBSERVATION")}
 output(receipt);exit(0)
}
if action=="focus" {
 guard let selected=windows().first(where:{($0[kCGWindowNumber as String] as? Int)==id && ($0[kCGWindowOwnerPID as String] as? Int)==pid}),let selectedTitle=selected[kCGWindowName as String] as? String else {fail("TARGET_GONE")}
 let app=AXUIElementCreateApplication(pid_t(pid));var value:CFTypeRef?
 guard AXUIElementCopyAttributeValue(app,kAXWindowsAttribute as CFString,&value) == .success,let rows=value as? [AXUIElement] else {fail("FOCUSED_WINDOW_UNAVAILABLE")}
 let matches=rows.filter { window in
  var position:CFTypeRef?;var size:CFTypeRef?;var point=CGPoint.zero;var dimensions=CGSize.zero
  guard AXUIElementCopyAttributeValue(window,kAXPositionAttribute as CFString,&position) == .success,
        AXUIElementCopyAttributeValue(window,kAXSizeAttribute as CFString,&size) == .success,
        let position,let size else {return false}
  return AXValueGetValue(position as! AXValue,.cgPoint,&point) && AXValueGetValue(size as! AXValue,.cgSize,&dimensions) && CGRect(origin:point,size:dimensions)==initial && matchesTitle(title(window),selectedTitle)
 }
 guard matches.count==1 else {fail("AMBIGUOUS_FOCUSED_WINDOW")}
 checkInput()
 guard let application=NSRunningApplication(processIdentifier:pid_t(pid)),application.activate() else {fail("TARGET_NOT_FOREGROUND")}
 guard AXUIElementPerformAction(matches[0],kAXRaiseAction as CFString) == .success else {fail("FOCUSED_WINDOW_UNAVAILABLE")}
 Thread.sleep(forTimeInterval:0.2);_=target(true)
 output(["ok":true]);exit(0)
}
func check() { let now=target(true);if now != initial { fail("TARGET_MOVED") } }
@discardableResult
func checkKeyboard(key: String? = nil) -> AXUIElement {
 guard target(false)==initial, let row=selectedWindow(id,pid), rect(row)==initial,
       NSWorkspace.shared.frontmostApplication?.processIdentifier==pid_t(pid) else {fail("TARGET_NOT_FOREGROUND")}
 // A field can be busy applying a text chunk. Wait for the read only.
 // Never retry a post or tolerate a different field.
 let (window,reason)=focusedWindow(row,initial,timeout:0.18)
 guard let window else {fail(reason)}
 checkInput(in:window)
 if let key, ["enter","delete","backspace"].contains(key) {
  if let review=ActionReview(pid:pid_t(pid),window:window).key(key) { fail(review.rawValue) }
  // The AX probe must never make a changed focus or a takeover acceptable.
  guard let fresh=selectedWindow(id,pid), rect(fresh)==initial,
        let current=focusedWindow(fresh,initial).0, CFEqual(current,window) else { fail("FOCUS_CHANGED") }
  checkInput(in:current)
 }
 return window
}

// An action can use a selection only if the same approved field, selection
// and length were witnessed before the model decided to act. No fallback to
// a key combination, window-wide select-all, clipboard or editor value.
func checkedEditor() -> (FocusedEditor,String) {
 let window=checkKeyboard()
 guard let stamp=inputProof["editor"] as? String, let focus=inputProof["focus"] as? String,
       let editor=FocusedEditor(pid:pid_t(pid),window:window,focus:focus)
 else { fail("FOCUS_CHANGED") }
 return (editor,stamp)
}

func readSelection(_ editor: FocusedEditor) -> SelectionState? {
 let field = inputProof["field"] as? String
 if field == nil && (input["continueField"] as? Bool == true || input["fieldNavigation"] as? Bool == true) {
  return nil
 }
 guard inputLease.open(), Date().timeIntervalSince1970*1000 < expires,
       AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(), let state=editor.read(expectedField:field)
 else { return nil }
 checkKeyboard()
 return state
}
func point()->CGPoint { guard let x=input["x"] as? Double,let y=input["y"] as? Double,x.isFinite,y.isFinite,x>=0,y>=0,x<initial.width,y<initial.height else { fail("INVALID_COORDINATE") };return CGPoint(x:initial.minX+x,y:initial.minY+y) }
func visibleHit(_ point: CGPoint, in approved: AXUIElement? = nil) -> AXUIElement? {
 // HID routing supplies the window-server annotations Chromium requires.
 // Actual AX hit testing ignores click-through remote-control/Dock overlays;
 // their fullscreen rectangles alone do not tell us who receives the click.
 var hit:AXUIElement?
 let system = AXUIElementCreateSystemWide()
 _ = AXUIElementSetMessagingTimeout(system, 0.045)
 var hitPid: pid_t = 0
 guard AXUIElementCopyElementAtPosition(system,Float(point.x),Float(point.y),&hit) == .success,
       let hit, AXUIElementGetPid(hit,&hitPid) == .success,hitPid==pid_t(pid) else { return nil }
 let app = AXUIElementCreateApplication(pid_t(pid))
 _ = AXUIElementSetMessagingTimeout(app, 0.045)
 _ = AXUIElementSetMessagingTimeout(hit, 0.045)
 guard let focused = axElement(axAttribute(app,kAXFocusedWindowAttribute)),
       approved == nil || CFEqual(focused,approved) else { return nil }
 if CFEqual(hit,focused) { return hit }
 guard let owner = axElement(axAttribute(hit,kAXWindowAttribute)), CFEqual(owner,focused) else { return nil }
 return hit
}

func checkVisible(_ point:CGPoint, in approved: AXUIElement? = nil, click: ClickTarget? = nil) {
 if approved == nil { check() }
 guard let hit=visibleHit(point,in:click?.window ?? approved) else { fail("TARGET_WINDOW_NOT_FOCUSED") }
 if let click {
  guard CFEqual(hit,click.hit) else { fail("FOCUS_CHANGED") }
  if let review=ActionReview(pid:pid_t(pid),window:click.window).activation(hit) { fail(review.rawValue) }
  guard let current=visibleHit(point,in:click.window), CFEqual(current,hit) else { fail("FOCUS_CHANGED") }
 }
}

// Resolve the window before sampling the final pixels. A slow AX lookup
// used to age the sample while a moving target could leave the same canvas.
// This local hit cannot grant a click. Recheck the window, hit, risk and
// physical input after capture, including when the pixels are identical.
typealias ClickTarget = (window: AXUIElement, hit: AXUIElement)
func prepareClick(_ point: CGPoint?) -> ClickTarget? {
 guard action == "click" else { return nil }
 checkInput()
 guard let point, let row=selectedWindow(id,pid), let window=focusedWindow(row,initial).0,
       let hit=visibleHit(point,in:window) else { fail("TARGET_WINDOW_NOT_FOCUSED") }
 return (window, hit)
}
func showPixelGuide(_ guide: PixelGuide, image: CGImage) -> Never {
    guard let proof = input["pointerProof"] as? [String: Any],
          pointerStillMatches(image, proof: proof, local: guide.local.origin,
                              bounds: initial, size: guide.local.size) else { fail("STALE_OBSERVATION") }
    // A path can cross another window between its vertices. Check the full
    // ink region before showing and on every display tick, without capturing
    // another image or exposing the list of windows to the host.
    func clearRoute(_ row: [String:Any]) -> Bool {
        guard let route = guide.route else { return true }
        guard (row[kCGWindowAlpha as String] as? CGFloat ?? 0) > 0,
              let app = NSRunningApplication(processIdentifier:pid_t(pid)),
              let bundle = input["bundleId"] as? String, app.bundleIdentifier == bundle,
              let path = input["path"] as? String, app.bundleURL?.resolvingSymlinksInPath().path == path,
              let above = CGWindowListCopyWindowInfo([.optionOnScreenAboveWindow,.excludeDesktopElements],
                                                      CGWindowID(id)) as? [[String:Any]]
        else { return false }
        return route.uncovered(origin:initial.origin,above:above,helperPID:Int(getpid()))
    }
    check()
    guard let row = selectedWindow(id, pid), let window = focusedWindow(row, initial).0,
          let geometry = input["expectedGeometry"] as? String else { fail("TARGET_WINDOW_NOT_FOCUSED") }
    // Only the owning window must be accessible. An image, canvas or other
    // custom-drawn element need not implement an AX button or have a label.
    guard clearRoute(row) else { fail("TARGET_HIDDEN") }
    for point in guide.visibilityPoints {
        guard inputLease.open(), Date().timeIntervalSince1970*1000 < expires else { fail("REVOKED") }
        checkVisible(point, in: window)
    }
    checkInput()
    let shown = MainActor.assumeIsolated {
        indicateControl(initial, guide: guide, onPaint: acknowledgePaint, stillCurrent: {
            guard inputLease.open(), Date().timeIntervalSince1970*1000 < expires,
                  AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(),
                  NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(pid),
                  let row = selectedWindow(id, pid), rect(row) == initial, liveGeometry(initial) == geometry,
                  clearRoute(row),
                  let focused = focusedWindow(row, initial).0, CFEqual(focused, window),
                  let now = request.desktopProof(initial), now.failure(inputProof, keyboard: false) == nil
            else { return false }
            return now.activity.permits(InputSample.current()) && inputLease.open()
        })
    }
    guard shown else { fail("STALE_OBSERVATION") }
    finishGuide()
}

@MainActor
func performGesture(_ p: CGPoint, image: CGImage, capture: @escaping () async -> CGImage?) async -> Never {
    guard let gesture = PointerGesture(input, size:initial.size) else { fail("INVALID_COORDINATE") }
    guard let proof = input["pointerProof"] as? [String:Any],
          pointerStillMatches(image, proof:proof, local:gesture.start, bounds:initial, through:gesture.destination)
    else { fail("STALE_OBSERVATION") }
    check()
    checkInput()
    guard let geometry = input["expectedGeometry"] as? String,
          let app = NSRunningApplication(processIdentifier:pid_t(pid)),
          let row = selectedWindow(id,pid), let window = focusedWindow(row,initial).0,
          let first = visibleHit(p,in:window) else { fail("TARGET_WINDOW_NOT_FOCUSED") }
    let review = ActionReview(pid:pid_t(pid), window:window)
    let dropPoint = gesture.destination.map { CGPoint(x:initial.minX+$0.x, y:initial.minY+$0.y) }
    if let destination = dropPoint {
        guard let drop = visibleHit(destination,in:window) else { fail("TARGET_WINDOW_NOT_FOCUSED") }
        if let reason = review.activation(drop) { fail(reason.rawValue) }
    }
    // These checks return a reason instead of exiting the process. Once a
    // drag has started, runPointer must post its prepared release on any exit.
    let driver = WindowPointerDriver(app:app, window:id, origin:initial.origin, validate:{ point, activating in
        guard inputLease.open(), Date().timeIntervalSince1970*1000 < expires else { return "REVOKED" }
        guard CGPreflightPostEventAccess(), AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(),
              let row = selectedWindow(id,pid), rect(row) == initial, liveGeometry(initial) == geometry,
              let focused = focusedWindow(row,initial).0, CFEqual(focused,window),
              let hit = visibleHit(point,in:window),
              !activating || point != p || CFEqual(hit,first),
              let current = request.desktopProof(initial) else { return "FOCUS_CHANGED" }
        if activating {
            if let reason = review.activation(hit) { return reason.rawValue }
            guard let checked = visibleHit(point,in:window), CFEqual(checked,hit)
            else { return "FOCUS_CHANGED" }
        }
        if let reason = current.failure(inputProof,keyboard:false) { return reason }
        guard inputLease.open(), Date().timeIntervalSince1970*1000 < expires else { return "REVOKED" }
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(pid) else { return "FOCUS_CHANGED" }
        return current.activity.permits(InputSample.current()) ? nil : "USER_TAKEOVER"
    }, belongs:{ point in
        inputLease.open() && Date().timeIntervalSince1970*1000 < expires && visibleHit(point,in:window) != nil
    }, recapture:{
        guard let fresh = await capture() else { return false }
        return pointerStillMatches(fresh, proof:proof, local:gesture.start, bounds:initial)
    })
    guard let driver else { fail("EVENT_FAILED") }
    var motionStart: CGPoint?
    if gesture.kind == .hover, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion,
       let cursor = CGEvent(source:nil)?.location,
       let origin = hoverOrigin(input,cursor:cursor,window:initial,target:gesture.start),
       pointerStillMatches(image,proof:proof,local:gesture.start,bounds:initial,through:origin) {
        motionStart = origin
    }
    if let reason = await runPointer(gesture,driver,speed:actionSpeed,hoverFrom:motionStart) { fail(reason) }
    output(["executed":true])
    exit(0)
}

func performPixelAction(_ p: CGPoint, image: CGImage, click: ClickTarget?) -> Never {
    guard action == "click" || action == "scroll" || action == "scroll_horizontal" else { fail("ACTION_DENIED") }
    let local = CGPoint(x: p.x-initial.minX, y: p.y-initial.minY)
    guard let proof = input["pointerProof"] as? [String: Any],
          pointerStillMatches(image, proof: proof, local: local, bounds: initial) else {
        fail("STALE_OBSERVATION")
    }
    guard let source = CGEventSource(stateID: .privateState) else { fail("EVENT_FAILED") }
    source.localEventsSuppressionInterval = 0
    if action == "click" {
        guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: p, mouseButton: .left),
              let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: p, mouseButton: .left)
        else { fail("EVENT_FAILED") }
        down.setIntegerValueField(.mouseEventClickState, value: 1)
        up.setIntegerValueField(.mouseEventClickState, value: 1)
        guard let click else { fail("FOCUS_CHANGED") }
        checkVisible(p,click:click)
        checkInput()
        down.post(tap: .cghidEventTap)
        usleep(useconds_t(actionSpeed.clickDelay*1_000_000))
        up.post(tap: .cghidEventTap)
    } else {
        guard let wheel = DesktopWheel(action: action, delta: input["delta"]) else { fail("INVALID_SCROLL") }
        guard let event = wheel.event(source) else { fail("EVENT_FAILED") }
        event.location = p
        checkVisible(p)
        checkInput()
        event.post(tap: .cghidEventTap)
    }
    output(["executed": true])
    exit(0)
}

func legacyWindowImage() -> CGImage? {
 // Use the same capture method and scale as the original observation on 14.0/14.1.
 let path=FileManager.default.temporaryDirectory.appendingPathComponent("momo-check-"+UUID().uuidString+".png")
 let capture=Process()
 capture.executableURL=URL(fileURLWithPath:"/usr/sbin/screencapture")
 capture.arguments=windowCaptureArguments(id,path.path)
 do {try capture.run();capture.waitUntilExit()} catch {return nil}
 let png=try? Data(contentsOf:path)
 do {try FileManager.default.removeItem(at:path)} catch {return nil}
 guard capture.terminationStatus==0,let png,let source=CGImageSourceCreateWithData(png as CFData,nil),
       let image=CGImageSourceCreateImageAtIndex(source,0,nil) else {return nil}
 return image
}

let isGesture = PointerGesture.Kind(rawValue:action) != nil
if action=="click" || action=="scroll" || action=="scroll_horizontal" || action=="guide" || isGesture {
 // Validate artwork before image capture. No guide, including a malformed
 // route, can ever become an input command or acquire a pointer position.
 let guide = action == "guide" ? PixelGuide(input,window:initial) : nil
 if action == "guide" && guide == nil { fail("INVALID_COORDINATE") }
 let p = action == "guide" ? nil : point()
 check()
 Task { @MainActor in
  let capture: () async -> CGImage?
  if #available(macOS 14.2, *), let bundle=input["bundleId"] as? String {
   do {
    let source=try await WindowCapture.open(id:id,pid:pid_t(pid),bundle:bundle,bounds:initial)
    capture = { try? await source.image() }
   } catch {fail("CAPTURE_FAILED")}
  } else {
   capture = { legacyWindowImage() }
  }
  let click = prepareClick(p)
  checkInput()
  guard let image = await capture() else { fail("CAPTURE_FAILED") }
  if let guide { showPixelGuide(guide,image:image) }
  guard let p else { fail("ACTION_DENIED") }
  if isGesture { await performGesture(p,image:image,capture:capture) }
  performPixelAction(p,image:image,click:click)
 }
 dispatchMain()
}
else if action=="select_text" {
 guard let raw=input["mode"] as? String, let mode=SelectionMode(rawValue:raw) else {fail("ACTION_DENIED")}
 let (editor,stamp)=checkedEditor()
 guard let receipt=selectText(mode,observed:stamp,focus:editor.focus,read:{ readSelection(editor) },
                              write:{ range in editor.write(range,permitted:{
                                checkKeyboard()
                                return inputLease.open()
                              }) })
 else {fail("SELECTION_UNCONFIRMED")}
 output(["executed":receipt.executed,"verified":true,"selected":receipt.actual.range.length>0,
         "editorStamp":receipt.actual.stamp(editor.focus)])
 exit(0)
}
else if action=="type" {
 guard let text=input["text"] as? String,let chunks=textChunks(text) else {fail("INVALID_TEXT")}
 if input["replaceSelection"] as? Bool == true {
  let (editor,stamp)=checkedEditor()
  var settled: SelectionState?
  guard typeIntoSelection(chunks,observed:stamp,focus:editor.focus,
          read:{ settled=readSelection(editor); return settled },post:{ postText($0,to:pid_t(pid)) },
          pause:{usleep(actionSpeed.textDelay)},wait:{usleep(5_000)})
  else { fail("FOCUS_CHANGED") }
  if input["continueField"] as? Bool == true, let settled {
   output(["executed":true, "editorStamp":settled.stamp(editor.focus)])
  } else { output(["executed":true]) }
  exit(0)
 }
 let complete=typeChunks(chunks,permitted:{
  checkKeyboard()
  return inputLease.open()
 },post:{postText($0,to:pid_t(pid))},pause:{usleep(actionSpeed.textDelay)})
 if !complete {fail("EVENT_FAILED")}
}
else if action=="key" {
 guard let key=input["key"] as? String, let stroke=desktopKey(key) else {fail("INVALID_TEXT")}
 guard let down=CGEvent(keyboardEventSource:nil,virtualKey:stroke.code,keyDown:true),
       let up=CGEvent(keyboardEventSource:nil,virtualKey:stroke.code,keyDown:false)
 else {fail("EVENT_FAILED")}
 down.flags=stroke.flags
 up.flags=stroke.flags
 var destination: [String:String]?
 if input["fieldNavigation"] as? Bool == true {
  guard key=="tab" || key=="shiftTab" else {fail("ACTION_DENIED")}
  let (editor,stamp)=checkedEditor()
  let deadline=DispatchTime.now().uptimeNanoseconds+180_000_000
  let available = { inputLease.open() && DispatchTime.now().uptimeNanoseconds < deadline &&
                    Date().timeIntervalSince1970*1000 < expires }
  guard let expected=editor.destination(reverse:key=="shiftTab",available:available),
        let field=expected["field"], field != inputProof["field"] as? String, available(),
        readSelection(editor)?.stamp(editor.focus)==stamp else {fail("FOCUS_CHANGED")}
  destination=expected
 }
 checkKeyboard(key:key)
 down.postToPid(pid_t(pid))
 up.postToPid(pid_t(pid))
 if let destination { output(["executed":true,"fieldDestination":destination]); exit(0) }
}
else {fail("UNSUPPORTED_ACTION")}
output(["executed":true])
