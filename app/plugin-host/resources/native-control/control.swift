import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit
import CryptoKit
import ImageIO
import Vision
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

// This code processes only an already authorized window. Hash source pixels
// before resizing so that a one-pixel state change survives the comparison.
func windowEvidence(_ image:CGImage, view:String, geometry:String, previous:[String:Any]?,
                    region:[String:Int]?, windowLimit:Int=1536, query:String?=nil) -> ([String:Any], CGImage?) {
 let w=image.width, h=image.height, stride=image.bytesPerRow, bpp=image.bitsPerPixel/8
 guard w>0, h>0, w<=16384, h<=16384, w*h<=20_000_000, bpp>0, bpp<=8,
       bpp*8==image.bitsPerPixel, stride>=w*bpp else {fail("CAPTURE_FAILED")}
 let full=CGRect(x:0,y:0,width:w,height:h)
 let format="\(image.bitsPerPixel):\(image.bitmapInfo.rawValue):\(String(describing:image.colorSpace?.name))"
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
 let tile=128
 // A detail read says nothing about changes outside the selected rectangle.
 // Keep its transform for nested crops, without promoting it to a full baseline.
 if view != "region" && view != "locate" {
  guard let data=image.dataProvider?.data, CFDataGetLength(data)>=stride*h,
        let bytes=CFDataGetBytePtr(data) else {fail("CAPTURE_FAILED")}
  withExtendedLifetime(data) {
   for y in Swift.stride(from:0,to:h,by:tile) {
    for x in Swift.stride(from:0,to:w,by:tile) {
     let width=min(tile,w-x), height=min(tile,h-y)
     var digest=SHA256()
     for row in y..<(y+height) {
      digest.update(bufferPointer:UnsafeRawBufferPointer(start:bytes.advanced(by:row*stride+x*bpp),count:width*bpp))
     }
     let hash=Data(digest.finalize()).base64EncodedString()
     if let old, tiles.count<old.count, old[tiles.count] != hash {
      changed=changed.union(CGRect(x:x,y:y,width:width,height:height))
     }
     tiles.append(hash)
    }
   }
  }
 }
 let signature:[String:Any]=["w":w,"h":h,"format":format,"geometry":geometry,"tiles":tiles]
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

let raw=FileHandle.standardInput.readDataToEndOfFile()
guard let input=(try? JSONSerialization.jsonObject(with:raw)) as? [String:Any], let action=input["action"] as? String else { fail("INVALID_INPUT") }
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
 output(["observationProtocol":1,"locateProtocol":1,"screenPermission":CGPreflightScreenCaptureAccess(),"inputPermission":AXIsProcessTrusted(),"targets":rows.filter{($0[kCGWindowLayer as String] as? Int)==0}.map{ w in let r=rect(w);return ["bundleId":NSRunningApplication(processIdentifier:pid_t(w[kCGWindowOwnerPID as String] as? Int ?? 0))?.bundleIdentifier ?? "","path":NSRunningApplication(processIdentifier:pid_t(w[kCGWindowOwnerPID as String] as? Int ?? 0))?.bundleURL?.resolvingSymlinksInPath().path ?? "","windowId":w[kCGWindowNumber as String] as? Int ?? 0,"ownerPid":w[kCGWindowOwnerPID as String] as? Int ?? 0,"name":w[kCGWindowOwnerName as String] as? String ?? "","title":w[kCGWindowName as String] as? String ?? "","bounds":["x":r.minX,"y":r.minY,"width":r.width,"height":r.height]] as [String:Any] }]);exit(0)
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
guard let id=input["windowId"] as? Int, let pid=input["ownerPid"] as? Int, id>0,pid>0 else { fail("INVALID_TARGET") }
let locating=action=="observe" && input["view"] as? String=="locate"
let query=locating ? locateQuery(input["query"]) : nil
if locating && query==nil {fail("ACTION_DENIED")}
let permissionSurfaces:Set<String> = ["dev.momo.electron","com.apple.systempreferences","com.apple.securityagent"]
// Preserve the no-shell and privileged-prompt boundaries for input.
let protectedInputs = ["terminal","iterm","warp","1password","keychain","system settings","activity monitor","codex","deepseek harness"]
func geometryKey(_ bounds:CGRect)->String {
 var displays=[CGDirectDisplayID](repeating:0,count:32), count:UInt32=0
 guard CGGetDisplaysWithRect(bounds,32,&displays,&count) == .success,count>0 else {fail("TARGET_HIDDEN")}
 return "\(bounds)|"+displays.prefix(Int(count)).sorted().map { display in
  let r=CGDisplayBounds(display)
  guard let mode=CGDisplayCopyDisplayMode(display) else {fail("TARGET_MOVED")}
  return "\(display):\(r):\(mode.pixelWidth):\(mode.pixelHeight):\(CGDisplayRotation(display))"
 }.joined(separator:"|")
}
func focusedWindow(_ w:[String:Any], _ r:CGRect)->(AXUIElement?,String) {
  let app=AXUIElementCreateApplication(pid_t(pid));var focused:CFTypeRef?
  guard AXUIElementCopyAttributeValue(app,kAXFocusedWindowAttribute as CFString,&focused) == .success,let focused else { return (nil,"FOCUSED_WINDOW_UNAVAILABLE") }
  guard CFGetTypeID(focused)==AXUIElementGetTypeID() else {return (nil,"FOCUSED_WINDOW_UNAVAILABLE")}
  let window=focused as! AXUIElement;var position:CFTypeRef?;var size:CFTypeRef?
  guard AXUIElementCopyAttributeValue(window,kAXPositionAttribute as CFString,&position) == .success,AXUIElementCopyAttributeValue(window,kAXSizeAttribute as CFString,&size) == .success,let position,let size else { return (nil,"FOCUSED_WINDOW_UNAVAILABLE") }
  var point=CGPoint.zero;var dimensions=CGSize.zero
  guard CFGetTypeID(position)==AXValueGetTypeID(), CFGetTypeID(size)==AXValueGetTypeID(),
        AXValueGetValue(position as! AXValue,.cgPoint,&point),AXValueGetValue(size as! AXValue,.cgSize,&dimensions),CGRect(origin:point,size:dimensions)==r else { return (nil,"TARGET_WINDOW_NOT_FOCUSED") }
  // Normal browser windows often share bounds. Cross-check the focused AX
  // title with the selected CG window, retaining fail-closed ambiguity checks.
  let selectedTitle=w[kCGWindowName as String] as? String ?? ""
  guard matchesTitle(title(window),selectedTitle) else {return (nil,"TARGET_WINDOW_NOT_FOCUSED")}
  let matches=windows().filter{($0[kCGWindowOwnerPID as String] as? Int)==pid && ($0[kCGWindowLayer as String] as? Int)==0 && rect($0)==r && matchesTitle(title(window),$0[kCGWindowName as String] as? String ?? "")}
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
 if let bundle=input["bundleId"] as? String, let path=input["path"] as? String { guard let app=NSRunningApplication(processIdentifier:pid_t(pid)),app.bundleIdentifier==bundle,app.bundleURL?.resolvingSymlinksInPath().path==path else { fail("APP_IDENTITY_CHANGED") } }
 let bundle = NSRunningApplication(processIdentifier:pid_t(pid))?.bundleIdentifier?.lowercased() ?? ""
 let name = (w[kCGWindowOwnerName as String] as? String ?? "").lowercased()
 if (action != "observe" || locating) && (permissionSurfaces.contains(bundle) || protectedInputs.contains(where: { name.contains($0) })) {
  fail("TARGET_DENIED")
 }
 if requireFront && (NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0) != pid_t(pid) { fail("TARGET_NOT_FOREGROUND") }
 let r=rect(w);if r.width<2 || r.height<2 { fail("TARGET_HIDDEN") }
 if input["expectedBounds"] != nil {
  guard let b=input["expectedBounds"] as? [String:Double],
        b["x"]==r.minX,b["y"]==r.minY,b["width"]==r.width,b["height"]==r.height else {fail("TARGET_MOVED")}
 }
 if let previous=input["expectedGeometry"] as? String,geometryKey(r) != previous {fail("TARGET_MOVED")}
 if requireFront {
  let (window,reason)=focusedWindow(w,r)
  if window==nil {fail(reason)}
 }
 return r
}
let initial=target(false)
if action=="observe" {
 guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
 let view=input["view"] as? String ?? "window"
 let geometry=geometryKey(initial)
 var result:[String:Any]=["bounds":["x":initial.minX,"y":initial.minY,"width":initial.width,"height":initial.height],"geometry":geometry]
 func finishObservation()->Never {
  guard CGPreflightScreenCaptureAccess() else {fail("SCREEN_PERMISSION_REQUIRED")}
  guard target(false)==initial,geometryKey(initial)==geometry else {fail("TARGET_MOVED")}
  output(result)
  exit(0)
 }
 if view=="status" {
  let front=NSRunningApplication(processIdentifier:pid_t(pid))?.isActive==true
  result["view"]=view
  result["appFrontmost"]=front
  if input["readFocus"] as? Bool == true {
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
 let p=Process();p.executableURL=URL(fileURLWithPath:"/usr/sbin/screencapture");p.arguments=windowCaptureArguments(id,path)
 try p.run();p.waitUntilExit();if p.terminationStatus != 0 { fail("CAPTURE_FAILED") }
 guard target(false)==initial,geometryKey(initial)==geometry else {fail("TARGET_MOVED")}
 let url=URL(fileURLWithPath:path)
 guard let source=CGImageSourceCreateWithURL(url as CFURL,nil),
       let image=CGImageSourceCreateImageAtIndex(source,0,nil) else {fail("CAPTURE_FAILED")}
 let (metadata,frame)=windowEvidence(image,view:view,geometry:geometry,previous:previous,
                                     region:input["region"] as? [String:Int],windowLimit:input["maxEdge"] as? Int ?? 1536,
                                     query:query)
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
guard AXIsProcessTrusted() else { fail("INPUT_PERMISSION_REQUIRED") }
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
 guard let application=NSRunningApplication(processIdentifier:pid_t(pid)),application.activate() else {fail("TARGET_NOT_FOREGROUND")}
 guard AXUIElementPerformAction(matches[0],kAXRaiseAction as CFString) == .success else {fail("FOCUSED_WINDOW_UNAVAILABLE")}
 Thread.sleep(forTimeInterval:0.2);_=target(true)
 output(["ok":true]);exit(0)
}
func check() { let now=target(true);if now != initial { fail("TARGET_MOVED") } }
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
if action=="click" {let p=point();checkVisible(p);guard let down=CGEvent(mouseEventSource:nil,mouseType:.leftMouseDown,mouseCursorPosition:p,mouseButton:.left),let up=CGEvent(mouseEventSource:nil,mouseType:.leftMouseUp,mouseCursorPosition:p,mouseButton:.left) else { fail("EVENT_FAILED") };down.setIntegerValueField(.mouseEventClickState,value:1);up.setIntegerValueField(.mouseEventClickState,value:1);down.post(tap:.cghidEventTap);usleep(20000);up.post(tap:.cghidEventTap)}
else if action=="type" { guard let text=input["text"] as? String,text.count<=500,!text.unicodeScalars.contains(where:{$0.value<32 || $0.value==127}) else { fail("INVALID_TEXT") };for character in text {check();let chars=Array(String(character).utf16);chars.withUnsafeBufferPointer{buffer in let down=CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:true)!;let up=CGEvent(keyboardEventSource:nil,virtualKey:0,keyDown:false)!;down.keyboardSetUnicodeString(stringLength:chars.count,unicodeString:buffer.baseAddress!);up.keyboardSetUnicodeString(stringLength:chars.count,unicodeString:buffer.baseAddress!);down.postToPid(pid_t(pid));up.postToPid(pid_t(pid))};usleep(12000)}}
else if action=="key" {
 guard let key=input["key"] as? String else {fail("INVALID_TEXT")}
 let keys:[String:CGKeyCode]=["enter":36,"tab":48,"escape":53,"backspace":51,"delete":117,"left":123,"right":124,"up":126,"down":125,"home":115,"end":119,"pageUp":116,"pageDown":121,"address":37,"back":33,"forward":30,"reload":15]
 guard let code=keys[key] else {fail("INVALID_TEXT")}
 check()
 for pressed in [true,false] {
  guard let event=CGEvent(keyboardEventSource:nil,virtualKey:code,keyDown:pressed) else {fail("EVENT_FAILED")}
  if ["address","back","forward","reload"].contains(key) {event.flags = .maskCommand}
  event.postToPid(pid_t(pid))
 }
}
else if action=="scroll" {let p=point();guard let delta=input["delta"] as? Int,abs(delta)<=768 else { fail("INVALID_SCROLL") };checkVisible(p);let event=CGEvent(scrollWheelEvent2Source:nil,units:.pixel,wheelCount:1,wheel1:Int32(delta),wheel2:0,wheel3:0)!;event.location=p;event.post(tap:.cghidEventTap)}
else {fail("UNSUPPORTED_ACTION")}
output(["executed":true])
