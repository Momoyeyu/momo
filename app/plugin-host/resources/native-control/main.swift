import AppKit
import CoreGraphics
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

func findWindowLabel(_ image:CGImage,query:String)->LabelMatch {
 let request=VNRecognizeTextRequest()
 request.recognitionLevel = .accurate
 request.usesLanguageCorrection=false
 // Use script selection only. Feeding the requested label into customWords
 // could turn a similar looking string into a spurious match.
 let kana=query.unicodeScalars.contains{(0x3040...0x30ff).contains($0.value) || (0xff66...0xff9f).contains($0.value)}
 let han=query.unicodeScalars.contains{(0x3400...0x9fff).contains($0.value) || (0x20000...0x323af).contains($0.value)}
 let languages=kana ? ["ja-JP","en-US"] : han ? ["zh-Hans","zh-Hant","ja-JP","en-US"] : ["en-US"]
 do {
  let supported=try request.supportedRecognitionLanguages()
  guard supported.contains(languages[0]) else {return .unavailable}
  request.recognitionLanguages=languages.filter(supported.contains)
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
                         local: CGPoint, bounds: CGRect) -> Bool {
    let w = image.width, h = image.height, stride = image.bytesPerRow, bpp = image.bitsPerPixel / 8
    guard w > 0, h > 0, w <= 16384, h <= 16384, w*h <= 20_000_000,
          proof["w"] as? Int == w, proof["h"] as? Int == h,
          proof["format"] as? String == bitmapFormat(image),
          (1...8).contains(bpp), bpp * 8 == image.bitsPerPixel, stride >= w*bpp,
          bounds.width.isFinite, bounds.height.isFinite, bounds.width >= 2, bounds.height >= 2,
          local.x >= 0, local.y >= 0, local.x < bounds.width, local.y < bounds.height,
          let data = image.dataProvider?.data, CFDataGetLength(data) >= stride*h,
          let bytes = CFDataGetBytePtr(data) else { return false }
    let indexX = min(w-1, Int(local.x / bounds.width * CGFloat(w))) / tileEdge
    let indexY = min(h-1, Int(local.y / bounds.height * CGFloat(h))) / tileEdge
    let i = indexY * ((w + tileEdge - 1) / tileEdge) + indexX
    let x = indexX * tileEdge, y = indexY * tileEdge
    let full = CGRect(x: 0, y: 0, width: w, height: h)
    var pixels = CGRect(x: x, y: y, width: tileEdge, height: tileEdge).intersection(full)
    let expected: String
    if let partial = proof["partial"] as? [String: String] {
        guard let rect = proof["crop"] as? [String: Int],
              let l = rect["x"], let t = rect["y"], let width = rect["width"], let height = rect["height"],
              l >= 0, t >= 0, width > 0, height > 0, width <= w-l, height <= h-t,
              let digest = partial[String(i)] else { return false }
        let crop = CGRect(x: l, y: t, width: width, height: height)
        guard crop.contains(CGPoint(x: local.x / bounds.width * CGFloat(w),
                                   y: local.y / bounds.height * CGFloat(h))) else { return false }
        pixels = pixels.intersection(crop)
        expected = digest
    } else {
        guard let tiles = proof["tiles"] as? [String], i < tiles.count else { return false }
        expected = tiles[i]
    }
    guard !pixels.isEmpty else { return false }
    return withExtendedLifetime(data) {
        tileDigest(bytes, stride: stride, bpp: bpp, pixels: pixels) == expected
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
 let tile=tileEdge
 var partial=[String:String]()
 let detail = view=="region" || view=="locate"
 // A detail read says nothing about changes outside the selected rectangle.
 // Keep its transform for nested crops, without promoting it to a full baseline.
 if !detail || guardPointer {
  guard let data=image.dataProvider?.data, CFDataGetLength(data)>=stride*h,
        let bytes=CFDataGetBytePtr(data) else {fail("CAPTURE_FAILED")}
  withExtendedLifetime(data) {
   for y in Swift.stride(from:0,to:h,by:tile) {
    for x in Swift.stride(from:0,to:w,by:tile) {
     let width=min(tile,w-x), height=min(tile,h-y)
     let pixels=CGRect(x:x,y:y,width:width,height:height).intersection(rect)
     guard !pixels.isEmpty else {continue}
     let hash=tileDigest(bytes,stride:stride,bpp:bpp,pixels:pixels)
     if detail {
      partial[String(y/tile*((w+tile-1)/tile)+x/tile)]=hash
      continue
     }
     if let old, tiles.count<old.count, old[tiles.count] != hash {
      changed=changed.union(CGRect(x:x,y:y,width:width,height:height))
     }
     tiles.append(hash)
    }
   }
  }
 }
 var signature:[String:Any]=["w":w,"h":h,"format":format,"geometry":geometry,"tiles":tiles]
 if !partial.isEmpty {
  signature["partial"]=partial
  signature["crop"]=["x":Int(rect.minX),"y":Int(rect.minY),"width":Int(rect.width),"height":Int(rect.height)]
 }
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
  result["sourceRect"]=["x":Int(rect.minX),"y":Int(rect.minY),"width":Int(rect.width),"height":Int(rect.height)]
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
// MARK: - Native command
let (input,openInputChannel)=readNativeRequest()
guard let action=input["action"] as? String else { fail("INVALID_INPUT") }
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
 output(["observationProtocol":1,"locateProtocol":1,"controlProtocol":1,"inputProtocol":1,"pointProtocol":1,"screenPermission":CGPreflightScreenCaptureAccess(),"inputPermission":AXIsProcessTrusted(),"targets":rows.filter{($0[kCGWindowLayer as String] as? Int)==0}.map{ w in let r=rect(w);return ["bundleId":NSRunningApplication(processIdentifier:pid_t(w[kCGWindowOwnerPID as String] as? Int ?? 0))?.bundleIdentifier ?? "","path":NSRunningApplication(processIdentifier:pid_t(w[kCGWindowOwnerPID as String] as? Int ?? 0))?.bundleURL?.resolvingSymlinksInPath().path ?? "","windowId":w[kCGWindowNumber as String] as? Int ?? 0,"ownerPid":w[kCGWindowOwnerPID as String] as? Int ?? 0,"name":w[kCGWindowOwnerName as String] as? String ?? "","title":w[kCGWindowName as String] as? String ?? "","bounds":["x":r.minX,"y":r.minY,"width":r.width,"height":r.height]] as [String:Any] }]);exit(0)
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
let id=input["windowId"] as? Int ?? 0
let pid=input["ownerPid"] as? Int ?? 0
guard id>0,pid>0,pid_t(exactly:pid) != nil,UInt32(exactly:id) != nil else { fail("INVALID_TARGET") }
let locating=action=="observe" && input["view"] as? String=="locate"
let readingControl=action=="observe" && input["view"] as? String=="control"
let writingControl=action=="press" || action=="set_checked" || action=="point"
let searching=locating || readingControl || writingControl
let query=searching ? locateQuery(input["query"]) : nil
if searching && query==nil {fail("ACTION_DENIED")}
let permissionSurfaces:Set<String> = ["dev.momo.electron","com.apple.systempreferences","com.apple.securityagent"]
// Preserve the no-shell and privileged-prompt boundaries for input.
let protectedInputs = ["terminal","iterm","warp","1password","keychain","system settings","activity monitor","codex","deepseek harness"]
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
func focusedWindow(_ w:[String:Any], _ r:CGRect, timeout:Float = 0.045)->(AXUIElement?,String) {
  let app=AXUIElementCreateApplication(pid_t(pid));var focused:CFTypeRef?
  _ = AXUIElementSetMessagingTimeout(app,timeout)
  guard AXUIElementCopyAttributeValue(app,kAXFocusedWindowAttribute as CFString,&focused) == .success,let focused else { return (nil,"FOCUSED_WINDOW_UNAVAILABLE") }
  guard CFGetTypeID(focused)==AXUIElementGetTypeID() else {return (nil,"FOCUSED_WINDOW_UNAVAILABLE")}
  let window=focused as! AXUIElement;var position:CFTypeRef?;var size:CFTypeRef?
  _ = AXUIElementSetMessagingTimeout(window,timeout)
  guard AXUIElementCopyAttributeValue(window,kAXPositionAttribute as CFString,&position) == .success,AXUIElementCopyAttributeValue(window,kAXSizeAttribute as CFString,&size) == .success,let position,let size else { return (nil,"FOCUSED_WINDOW_UNAVAILABLE") }
  var point=CGPoint.zero;var dimensions=CGSize.zero
  guard CFGetTypeID(position)==AXValueGetTypeID(), CFGetTypeID(size)==AXValueGetTypeID(),
        AXValueGetValue(position as! AXValue,.cgPoint,&point),AXValueGetValue(size as! AXValue,.cgSize,&dimensions),CGRect(origin:point,size:dimensions)==r else { return (nil,"TARGET_WINDOW_NOT_FOCUSED") }
  // Normal browser windows often share bounds. Cross-check the focused AX
  // title with the selected CG window, retaining fail-closed ambiguity checks.
  let selectedTitle=w[kCGWindowName as String] as? String ?? ""
  let axTitle=title(window)
  guard matchesTitle(axTitle,selectedTitle),!gamePurpose || axTitle==selectedTitle else {return (nil,"TARGET_WINDOW_NOT_FOCUSED")}
  let matches=windows().filter{($0[kCGWindowOwnerPID as String] as? Int)==pid && ($0[kCGWindowLayer as String] as? Int)==0 && rect($0)==r && matchesTitle(axTitle,$0[kCGWindowName as String] as? String ?? "")}
  guard matches.count==1 && (matches[0][kCGWindowNumber as String] as? Int)==id else { return (nil,"AMBIGUOUS_FOCUSED_WINDOW") }
  return (window,"")
}
func focusState(_ bounds:CGRect)->[String:Any] {
 guard input["readFocus"] as? Bool == true, AXIsProcessTrusted(),
       let selected=selectedWindow(id,pid),
       let bundle=NSRunningApplication(processIdentifier:pid_t(pid))?.bundleIdentifier?.lowercased(),
       !permissionSurfaces.contains(bundle), let name=(selected[kCGWindowOwnerName as String] as? String)?.lowercased(),
       !protectedInputs.contains(where:{name.contains($0)}) else {return [:]}
 guard let window=focusedWindow(selected,bounds).0 else {return [:]}
 let app=AXUIElementCreateApplication(pid_t(pid))
 var state:[String:Any]=["windowFocused":true]
 func attribute(_ item:AXUIElement,_ key:String)->CFTypeRef? {
  var value:CFTypeRef?
  guard AXUIElementCopyAttributeValue(item,key as CFString,&value) == .success else {return nil}
  return value
 }
 // No subtree walk, labels, document contents, editable values or password fields.
 guard let item=attribute(app,kAXFocusedUIElementAttribute), CFGetTypeID(item)==AXUIElementGetTypeID() else {return state}
 let element=item as! AXUIElement
 var owner:pid_t=0
 guard AXUIElementGetPid(element,&owner) == .success, owner==pid_t(pid),
       let parent=attribute(element,kAXWindowAttribute), CFEqual(parent,window),
       let role=attribute(element,kAXRoleAttribute) as? String,
       [kAXButtonRole,kAXCheckBoxRole,kAXRadioButtonRole,kAXPopUpButtonRole,kAXSliderRole].contains(role) else {return state}
 var focus:[String:Any]=["role":role]
 if let enabled=attribute(element,kAXEnabledAttribute) as? Bool {focus["enabled"]=enabled}
 if [kAXCheckBoxRole,kAXRadioButtonRole].contains(role),
    let value=attribute(element,kAXValueAttribute) as? Int, value==0 || value==1 {focus["checked"]=value==1}
 guard let now=attribute(app,kAXFocusedUIElementAttribute), CFEqual(now,element),
       let current=focusedWindow(selected,bounds).0, CFEqual(current,window),
       NSWorkspace.shared.frontmostApplication?.processIdentifier==pid_t(pid) else {return [:]}
 state["focus"]=focus
 return state
}
func target(_ requireFront:Bool)->CGRect {
 guard let w=selectedWindow(id,pid) else { fail("TARGET_GONE") }
 if gamePurpose {
  guard let identity=gameBinding(w),input["bundleId"] as? String==identity.bundle,
        input["path"] as? String==identity.path,input["gameInstance"] as? String==identity.instance else {fail("APP_IDENTITY_CHANGED")}
 } else if let bundle=input["bundleId"] as? String, let path=input["path"] as? String { guard let app=NSRunningApplication(processIdentifier:pid_t(pid)),app.bundleIdentifier==bundle,app.bundleURL?.resolvingSymlinksInPath().path==path else { fail("APP_IDENTITY_CHANGED") } }
 let bundle = NSRunningApplication(processIdentifier:pid_t(pid))?.bundleIdentifier?.lowercased() ?? ""
 let name = (w[kCGWindowOwnerName as String] as? String ?? "").lowercased()
 if (action != "observe" || searching) && (permissionSurfaces.contains(bundle) || protectedInputs.contains(where: { name.contains($0) })) {
  fail("TARGET_DENIED")
 }
 if requireFront && (NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0) != pid_t(pid) { fail("TARGET_NOT_FOREGROUND") }
 let r=rect(w);if r.width<2 || r.height<2 { fail("TARGET_HIDDEN") }
 if input["expectedBounds"] != nil {
  guard let b=input["expectedBounds"] as? [String:Double],
        b["x"]==r.minX,b["y"]==r.minY,b["width"]==r.width,b["height"]==r.height else {fail("TARGET_MOVED")}
 }
 if !gamePurpose,let previous=input["expectedGeometry"] as? String,geometryKey(r) != previous {fail("TARGET_MOVED")}
 if requireFront {
  let (window,reason)=focusedWindow(w,r)
  if window==nil {fail(reason)}
 }
 return r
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

func desktopProof(in verifiedWindow: AXUIElement? = nil) -> DesktopProof? {
 guard !gamePurpose, AXIsProcessTrusted(), let row=selectedWindow(id,pid),
       let app=NSRunningApplication(processIdentifier:pid_t(pid)),let bundle=app.bundleIdentifier,
       let name=row[kCGWindowOwnerName as String] as? String,
       !permissionSurfaces.contains(bundle.lowercased()), !protectedInputs.contains(where:{name.lowercased().contains($0)})
 else {return nil}
 let sample=InputSample.current()
 let visibleTitle=row[kCGWindowName as String] as? String ?? ""
 let context=ControlState.identity([String(id),String(pid),bundle,visibleTitle,app.isActive ? "front" : "background"])
 let needsField=verifiedWindow != nil || input["action"] as? String=="observe" && !readingControl
 let focus=app.isActive && needsField ? (verifiedWindow ?? focusedWindow(row,initial).0)
  .flatMap{DesktopProof.keyboardTarget(pid_t(pid),window:$0)} : nil
 return DesktopProof(activity:sample,context:context,focus:focus)
}

func namedControls() -> WindowControls {
 guard !gamePurpose, let query, input["path"] is String, input["bundleId"] is String else {fail("ACTION_DENIED")}
 guard AXIsProcessTrusted() else {fail("INPUT_PERMISSION_REQUIRED")}
 guard CGPreflightScreenCaptureAccess() else {fail("SCREEN_PERMISSION_REQUIRED")}
 guard target(true)==initial, let row=selectedWindow(id,pid), let focused=focusedWindow(row,initial).0
 else { fail("TARGET_WINDOW_NOT_FOCUSED") }
 return WindowControls(window:focused, pid:pid_t(pid), bounds:initial, query:query)
}

if action=="observe" {
 guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
 let view=input["view"] as? String ?? "window"
 let geometry=geometryKey(initial)
 let start=DispatchTime.now().uptimeNanoseconds
 let activity=gamePurpose ? gameActivity(initial,pid_t(pid)) : nil
 let beforeInput=input["guardInput"] as? Bool == true ? desktopProof() : nil
 let initialGameTitle=gamePurpose ? selectedWindow(id,pid)?[kCGWindowName as String] as? String : nil
 var hud=false
 var result:[String:Any]=["bounds":["x":initial.minX,"y":initial.minY,"width":initial.width,"height":initial.height],"geometry":geometry]
 func finishObservation()->Never {
  guard CGPreflightScreenCaptureAccess() else {fail("SCREEN_PERMISSION_REQUIRED")}
  guard target(false)==initial,geometryKey(initial)==geometry else {fail("TARGET_MOVED")}
  if let before=activity {
   guard let instance=input["gameInstance"] as? String,
         let title=selectedWindow(id,pid)?[kCGWindowName as String] as? String,title==initialGameTitle else {fail("TARGET_GONE")}
   let after=gameActivity(initial,pid_t(pid))
   let idle=before.idle && after.idle && before.counters==after.counters
   let centered=before.centered && after.centered
   result["appFrontmost"]=before.active && after.active
   result["gameCursorCentered"]=centered
   result["gameInputIdle"]=idle
   result["gameHudVisible"]=hud
   result["geometry"]=gameStamp(start,geometry,instance,title,after.counters,
                                before.active && after.active && centered && idle && hud)
  }
  if let beforeInput {
   result["inputProof"]=beforeInput.evidence(until:InputSample.current())
  }
  output(result)
  exit(0)
 }
 if readingControl {
  let controls=namedControls()
  let match=controls.resolve(available:{ NSWorkspace.shared.frontmostApplication?.processIdentifier==pid_t(pid) })
  guard CFEqual(controls.window,namedControls().window) else {fail("TARGET_WINDOW_NOT_FOCUSED")}
  result["view"]=view
  result.merge(match.evidence){_,new in new}
  finishObservation()
 }
 if view=="status" {
  let front=NSRunningApplication(processIdentifier:pid_t(pid))?.isActive==true
  result["view"]=view
  result["appFrontmost"]=front
  if !gamePurpose && input["readFocus"] as? Bool == true {
   if !AXIsProcessTrusted() {result["focusStatus"]="unavailable"}
   else if !front {result["focusStatus"]="background"}
   else {
    result.merge(focusState(initial)){_,new in new}
    result["focusStatus"]=result["focus"]==nil ? "unverified" : "observed"
   }
  }
  finishObservation()
 }
 guard ["window","overview","changes","region","locate"].contains(view) else {fail("ACTION_DENIED")}
 let previous=input["previous"] as? [String:Any]
 if view=="region",previous?["geometry"] as? String != geometry {fail("STALE_OBSERVATION")}
 // Fixed system utility captures only the selected existing window; no whole-desktop fallback.
 guard let path=input["output"] as? String else { fail("OUTPUT_REQUIRED") }
 if #available(macOS 14.2, *), !gamePurpose, let bundle=input["bundleId"] as? String {
  Task { @MainActor in
   do {
    let source=try await WindowCapture.open(id:id,pid:pid_t(pid),bundle:bundle,bounds:initial)
    var wait=ChangeWait(started:DispatchTime.now().uptimeNanoseconds)
    while true {
     guard CGPreflightScreenCaptureAccess() else {fail("SCREEN_PERMISSION_REQUIRED")}
     guard target(false)==initial,geometryKey(initial)==geometry else {fail("TARGET_MOVED")}
     let image=try await source.image()
     let (metadata,frame)=windowEvidence(image,view:view,geometry:geometry,previous:previous,
         region:input["region"] as? [String:Int],windowLimit:input["maxEdge"] as? Int ?? 1536,
         query:query,guardPointer:beforeInput != nil)
     if view=="changes",input["waitForChange"] as? Bool == true,
        wait.retry(unchanged:metadata["changed"] as? Bool == false,now:DispatchTime.now().uptimeNanoseconds) {
      if let beforeInput,!beforeInput.activity.permits(InputSample.current()) {fail("USER_TAKEOVER")}
      try await Task.sleep(nanoseconds:40_000_000)
      continue
     }
     if let frame {
      guard let bytes=NSBitmapImageRep(cgImage:frame).representation(using:.png,properties:[:])
      else {fail("CAPTURE_FAILED")}
      try bytes.write(to:URL(fileURLWithPath:path),options:.atomic)
     }
     result.merge(metadata){_,new in new}
     finishObservation()
    }
   } catch {fail("CAPTURE_FAILED")}
  }
  dispatchMain()
 }
 let p=Process();p.executableURL=URL(fileURLWithPath:"/usr/sbin/screencapture");p.arguments=windowCaptureArguments(id,path)
 try p.run();p.waitUntilExit();if p.terminationStatus != 0 { fail("CAPTURE_FAILED") }
 guard target(false)==initial,geometryKey(initial)==geometry else {fail("TARGET_MOVED")}
 let url=URL(fileURLWithPath:path)
 guard let source=CGImageSourceCreateWithURL(url as CFURL,nil),
       let image=CGImageSourceCreateImageAtIndex(source,0,nil) else {fail("CAPTURE_FAILED")}
 if gamePurpose {hud=gameCrosshair(image,bounds:initial)}
 let (metadata,frame)=windowEvidence(image,view:view,geometry:geometry,previous:previous,
                                     region:input["region"] as? [String:Int],windowLimit:input["maxEdge"] as? Int ?? 1536,
                                     query:query,guardPointer:beforeInput != nil)
 result.merge(metadata){_,new in new}
 if locating && frame==nil {
  // A non-unique result may never leave a usable screenshot for the host.
  do { try FileManager.default.removeItem(at:url) } catch {fail("CAPTURE_FAILED")}
 }
 if let frame, locating || frame.width != image.width || frame.height != image.height {
  guard let bytes=NSBitmapImageRep(cgImage:frame).representation(using:.png,properties:[:]) else {fail("CAPTURE_FAILED")}
  try bytes.write(to:url,options:.atomic)
 }
 finishObservation()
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
let keyboard=action=="type" || action=="key"
func checkInput(in verifiedWindow: AXUIElement? = nil) {
 guard inputLease.open(),Date().timeIntervalSince1970*1000 < expires else {fail("REVOKED")}
 guard CGPreflightScreenCaptureAccess(),let proof=desktopProof(in:verifiedWindow) else {fail("STALE_OBSERVATION")}
 if let error=proof.failure(inputProof,keyboard:keyboard) {fail(error)}
 guard inputLease.open(),Date().timeIntervalSince1970*1000 < expires else {fail("REVOKED")}
 // A foreground change or a real keystroke during an AX call cancels the dispatch.
 if action != "focus", NSWorkspace.shared.frontmostApplication?.processIdentifier != pid_t(pid) {
  fail("TARGET_NOT_FOREGROUND")
 }
 guard proof.activity.permits(InputSample.current()) else {fail("USER_TAKEOVER")}
}
if !keyboard {checkInput()}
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
  let shown=MainActor.assumeIsolated { indicateControl(frame,stillCurrent:{
   guard inputLease.open(), Date().timeIntervalSince1970*1000 < expires,
         activity.permits(InputSample.current()), AXIsProcessTrusted(), CGPreflightScreenCaptureAccess(),
         NSWorkspace.shared.frontmostApplication?.processIdentifier==pid_t(pid),
         let row=selectedWindow(id,pid),rect(row)==initial,
         let focused=focusedWindow(row,initial).0,CFEqual(focused,controls.window),
         axBounds(item)==frame else {return false}
   return controls.belongs(item)
  }) }
  guard shown else {fail("STALE_OBSERVATION")}
  output(["indicated":true,"executed":false]);exit(0)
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
 var deadline:UInt64=0
 // Resolve again before dispatch. A same-title replacement or a sheet that
 // appeared during inference must not redirect a delayed input.
 func currentControl()->ControlState? {
  guard CFEqual(controls.window,namedControls().window),
        case .unique(let item,let state)=controls.resolve(available:{
           inputLease.open() && (deadline==0 || DispatchTime.now().uptimeNanoseconds < deadline)
        }) else {return nil}
  if let reference,!CFEqual(reference,item) {return nil}
  guard inputLease.open() else {return nil}
  reference=item
  return state
 }
 let receipt=applyControl(operation,token:token,read:currentControl,press:{
  guard let item=reference, CFEqual(controls.window,namedControls().window) else {return false}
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
  guard DispatchTime.now().uptimeNanoseconds<deadline else {return false}
  usleep(25_000)
  return true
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
func checkKeyboard() {
 guard target(false)==initial, let row=selectedWindow(id,pid), rect(row)==initial,
       NSWorkspace.shared.frontmostApplication?.processIdentifier==pid_t(pid) else {fail("TARGET_NOT_FOREGROUND")}
 // A field can be busy applying a text chunk. Wait for the read only.
 // Never retry a post or tolerate a different field.
 let (window,reason)=focusedWindow(row,initial,timeout:0.18)
 guard let window else {fail(reason)}
 checkInput(in:window)
}
func point()->CGPoint { guard let x=input["x"] as? Double,let y=input["y"] as? Double,x.isFinite,y.isFinite,x>=0,y>=0,x<initial.width,y<initial.height else { fail("INVALID_COORDINATE") };return CGPoint(x:initial.minX+x,y:initial.minY+y) }
func checkVisible(_ point:CGPoint) {
 check()
 // HID routing supplies the window-server annotations Chromium requires.
 // Actual AX hit testing ignores click-through remote-control/Dock overlays;
 // their fullscreen rectangles alone do not tell us who receives the click.
 var hit:AXUIElement?
 guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(),Float(point.x),Float(point.y),&hit) == .success,let hit else {fail("TARGET_WINDOW_NOT_FOCUSED")}
 var hitPid:pid_t=0;var focused:CFTypeRef?;var hitWindow:CFTypeRef?
 guard AXUIElementGetPid(hit,&hitPid) == .success,hitPid==pid_t(pid),
       AXUIElementCopyAttributeValue(AXUIElementCreateApplication(pid_t(pid)),kAXFocusedWindowAttribute as CFString,&focused) == .success,let focused else {fail("TARGET_WINDOW_NOT_FOCUSED")}
 if CFEqual(hit,focused) {return}
 guard AXUIElementCopyAttributeValue(hit,kAXWindowAttribute as CFString,&hitWindow) == .success,let hitWindow,CFEqual(hitWindow,focused) else {fail("TARGET_WINDOW_NOT_FOCUSED")}
}
func sendPointer(_ p: CGPoint, image: CGImage) -> Never {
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
        checkVisible(p)
        checkInput()
        down.post(tap: .cghidEventTap)
        usleep(20_000)
        up.post(tap: .cghidEventTap)
    } else {
        guard let delta = input["delta"] as? Int, (-768...768).contains(delta), delta != 0 else { fail("INVALID_SCROLL") }
        guard let event = CGEvent(scrollWheelEvent2Source: source, units: .pixel,
                                  wheelCount: 1, wheel1: Int32(delta), wheel2: 0, wheel3: 0) else { fail("EVENT_FAILED") }
        event.location = p
        checkVisible(p)
        checkInput()
        event.post(tap: .cghidEventTap)
    }
    output(["executed": true])
    exit(0)
}

if action=="click" || action=="scroll" {
 let p=point()
 check()
 if #available(macOS 14.2, *), let bundle=input["bundleId"] as? String {
  Task { @MainActor in
   do {
    let source=try await WindowCapture.open(id:id,pid:pid_t(pid),bundle:bundle,bounds:initial)
    checkInput()
    sendPointer(p,image:try await source.image())
   } catch {fail("CAPTURE_FAILED")}
  }
  dispatchMain()
 }
 // Use the same capture method and scale as the original observation on 14.0/14.1.
 let path=FileManager.default.temporaryDirectory.appendingPathComponent("momo-check-"+UUID().uuidString+".png")
 let capture=Process()
 capture.executableURL=URL(fileURLWithPath:"/usr/sbin/screencapture")
 capture.arguments=windowCaptureArguments(id,path.path)
 do {try capture.run();capture.waitUntilExit()} catch {fail("CAPTURE_FAILED")}
 let png=try? Data(contentsOf:path)
 do {try FileManager.default.removeItem(at:path)} catch {fail("CAPTURE_FAILED")}
 guard capture.terminationStatus==0,let png,let source=CGImageSourceCreateWithData(png as CFData,nil),
       let image=CGImageSourceCreateImageAtIndex(source,0,nil) else {fail("CAPTURE_FAILED")}
 sendPointer(p,image:image)
}
else if action=="type" {
 guard let text=input["text"] as? String,let chunks=textChunks(text) else {fail("INVALID_TEXT")}
 let complete=typeChunks(chunks,permitted:{
  checkKeyboard()
  return inputLease.open()
 },post:{postText($0,to:pid_t(pid))},pause:{usleep(12_000)})
 if !complete {fail("EVENT_FAILED")}
}
else if action=="key" {
 guard let key=input["key"] as? String else {fail("INVALID_TEXT")}
 let keys:[String:CGKeyCode]=["enter":36,"tab":48,"escape":53,"backspace":51,"delete":117,"left":123,"right":124,"up":126,"down":125,"home":115,"end":119,"pageUp":116,"pageDown":121,"address":37,"back":33,"forward":30,"reload":15]
 guard let code=keys[key] else {fail("INVALID_TEXT")}
 checkKeyboard()
 for pressed in [true,false] {
  guard let event=CGEvent(keyboardEventSource:nil,virtualKey:code,keyDown:pressed) else {fail("EVENT_FAILED")}
  if ["address","back","forward","reload"].contains(key) {event.flags = .maskCommand}
  event.postToPid(pid_t(pid))
 }
}
else {fail("UNSUPPORTED_ACTION")}
output(["executed":true])
