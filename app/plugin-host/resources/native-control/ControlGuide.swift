import AppKit

// AX coordinates start at the top-left of the primary display. AppKit uses
// the bottom-left of that display, even when the selected window is elsewhere.
func guideBounds(_ target: CGRect, primaryHeight: CGFloat) -> CGRect? {
    guard primaryHeight.isFinite, primaryHeight > 0, target.origin.x.isFinite, target.origin.y.isFinite,
          target.width >= 2, target.height >= 2, target.width <= 1200, target.height <= 400 else { return nil }
    return CGRect(x: target.minX, y: primaryHeight - target.maxY,
                  width: target.width, height: target.height).insetBy(dx: -9, dy: -9)
}

private func coordinate(_ value: Any?) -> CGFloat? {
    guard let number = value as? NSNumber,
          CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return nil }
    return CGFloat(number.doubleValue)
}

// One short, open route. The helper determines every stroke, including the
// start ring, arrowhead, contrast outline and the margin around their ink.
struct GuidePath {
    let points: [CGPoint]
    let frame: CGRect

    init?(_ input: [String:Any], within window: CGRect) {
        let fields: Set<String> = [
            "action","shape","points","guideClip","guidePathProtocol","guideAckProtocol",
            "windowId","ownerPid","bundleId","path","expectedBounds","expectedGeometry",
            "pointerProof","inputProof","inputLease","expiresAt",
        ]
        guard Set(input.keys).isSubset(of:fields), input["action"] as? String == "guide",
              input["shape"] as? String == "path", coordinate(input["guidePathProtocol"]) == 1,
              let clip = input["guideClip"] as? [String:Any], clip.count == 4,
              let x = coordinate(clip["x"]), let y = coordinate(clip["y"]),
              let w = coordinate(clip["width"]), let h = coordinate(clip["height"]), w > 0, h > 0,
              let raw = input["points"] as? [[String:Any]], (2...6).contains(raw.count) else { return nil }
        let crop = CGRect(x:x, y:y, width:w, height:h)
        guard window.contains(crop) else { return nil }
        var vertices = [CGPoint]()
        for point in raw {
            guard point.count == 2, let x = coordinate(point["x"]), let y = coordinate(point["y"]),
                  crop.contains(CGPoint(x:x, y:y)) else { return nil }
            vertices.append(CGPoint(x:x, y:y))
        }
        // Include the full path in the tile check, even where both endpoints
        // sit in other tiles. Never clip the endpoint or move it to fit.
        let xs = vertices.map(\.x), ys = vertices.map(\.y)
        guard let minX = xs.min(), let maxX = xs.max(), let minY = ys.min(), let maxY = ys.max()
        else { return nil }
        let ink = CGRect(x:floor(minX)-10, y:floor(minY)-10,
                         width:ceil(maxX)-floor(minX)+20, height:ceil(maxY)-floor(minY)+20)
        guard crop.contains(ink), max(ink.width,ink.height) <= 320, ink.width*ink.height <= 49152,
              Self.unambiguous(vertices) else { return nil }
        points = vertices
        frame = ink
    }

    private static func unambiguous(_ points: [CGPoint]) -> Bool {
        let segments = Array(zip(points,points.dropFirst()))
        func side(_ a: CGPoint, _ b: CGPoint, _ p: CGPoint) -> CGFloat {
            (b.x-a.x)*(p.y-a.y) - (b.y-a.y)*(p.x-a.x)
        }
        var total: CGFloat = 0
        for (i,(a,b)) in segments.enumerated() {
            let dx = b.x-a.x, dy = b.y-a.y, length = hypot(dx,dy)
            total += length
            guard length >= 18, total <= 480 else { return false }
            // No loop, retracing, or endpoint close enough to look like a
            // second start or finish. Check interior crossings separately.
            for (j,p) in points.enumerated() where j != i && j != i+1 {
                let t = min(1, max(0, ((p.x-a.x)*dx+(p.y-a.y)*dy)/(length*length)))
                guard hypot(p.x-a.x-t*dx,p.y-a.y-t*dy) >= 14 else { return false }
            }
            for (c,d) in segments.dropFirst(i+2) {
                if side(a,b,c)*side(a,b,d) < 0 && side(c,d,a)*side(c,d,b) < 0 { return false }
            }
        }
        return true
    }

    // Validate coverage even between the AX samples. Only this helper's
    // own non-activating panel may overlap the route while it is visible.
    func uncovered(origin: CGPoint, above: [[String:Any]], helperPID: Int) -> Bool {
        let area = frame.offsetBy(dx:origin.x,dy:origin.y)
        for row in above {
            guard let pid = row[kCGWindowOwnerPID as String] as? Int else { return false }
            if pid == helperPID || row[kCGWindowAlpha as String] as? CGFloat == 0 { continue }
            guard let fields = row[kCGWindowBounds as String] as? NSDictionary,
                  let box = CGRect(dictionaryRepresentation:fields), !box.isEmpty,
                  box.minX.isFinite, box.minY.isFinite, box.maxX.isFinite, box.maxY.isFinite,
                  !box.intersects(area) else { return false }
        }
        return true
    }

    func outline() -> NSBezierPath {
        let p = points.map { CGPoint(x:$0.x-frame.minX,y:$0.y-frame.minY) }
        let end = p.count-1
        func unit(_ a: CGPoint, _ b: CGPoint) -> CGVector {
            let dx = b.x-a.x, dy = b.y-a.y, length = hypot(dx,dy)
            return CGVector(dx:dx/length,dy:dy/length)
        }
        let start = unit(p[0],p[1]), finish = unit(p[end-1],p[end])
        let path = NSBezierPath(ovalIn:CGRect(x:p[0].x-4,y:p[0].y-4,width:8,height:8))
        path.lineJoinStyle = .round
        path.lineCapStyle = .round
        path.move(to:CGPoint(x:p[0].x+4*start.dx,y:p[0].y+4*start.dy))
        for point in p.dropFirst().dropLast() { path.line(to:point) }
        let tip = CGPoint(x:p[end].x-3*finish.dx,y:p[end].y-3*finish.dy)
        let base = CGPoint(x:tip.x-9*finish.dx,y:tip.y-9*finish.dy)
        path.line(to:tip)
        path.move(to:CGPoint(x:base.x+5*finish.dy,y:base.y-5*finish.dx))
        path.line(to:tip)
        path.line(to:CGPoint(x:base.x-5*finish.dy,y:base.y+5*finish.dx))
        return path
    }
}

// No application-supplied text, fills, display coordinates or mouse events.
struct PixelGuide {
    private enum Shape: String { case circle, arrow, box, path }
    private let shape: Shape
    private let window: CGRect
    private let panel: CGRect
    let route: GuidePath?
    let local: CGRect

    init?(_ input: [String: Any], window: CGRect) {
        guard let name = input["shape"] as? String, let shape = Shape(rawValue: name),
              window.minX.isFinite, window.minY.isFinite, window.width.isFinite, window.height.isFinite,
              min(window.width, window.height) >= 20 else { return nil }
        self.window = window
        self.shape = shape
        let available = CGRect(origin: .zero, size: window.size)
        if shape == .path {
            guard let path = GuidePath(input,within:available) else { return nil }
            route = path
            local = path.frame
            panel = path.frame
            return
        }
        route = nil
        guard input["points"] == nil, input["guideClip"] == nil, input["guidePathProtocol"] == nil,
              let x = coordinate(input["x"]), let y = coordinate(input["y"]),
              x >= 0, y >= 0, x < window.width, y < window.height else { return nil }
        if shape == .box {
            guard let w = coordinate(input["width"]), let h = coordinate(input["height"]),
                  (4...320).contains(w), (4...320).contains(h), w*h <= 49152,
                  x+w <= window.width, y+h <= window.height else { return nil }
            local = CGRect(x: x, y: y, width: w, height: h)
            panel = local.insetBy(dx: -8, dy: -8).integral.intersection(available)
        } else {
            guard input["width"] == nil, input["height"] == nil else { return nil }
            local = CGRect(x: x, y: y, width: 0, height: 0)
            if shape == .circle {
                panel = local.insetBy(dx: -20, dy: -20).integral.intersection(available)
            } else {
                // Always approach from the side with room. Stop short of the
                // actual target so the tip never hides a small icon.
                let w = min(40, max(x, window.width-x)), h = min(40, max(y, window.height-y))
                guard min(w,h) >= 24 else { return nil }
                panel = CGRect(x: x < available.midX ? x : x-w, y: y < available.midY ? y : y-h,
                               width: w, height: h).integral.intersection(available)
            }
        }
    }

    func panelBounds(primaryHeight: CGFloat) -> CGRect {
        CGRect(x: window.minX + panel.minX, y: primaryHeight - window.minY - panel.maxY,
               width: panel.width, height: panel.height)
    }

    var visibilityPoints: [CGPoint] {
        if let route {
            var samples = route.points
            for (a,b) in zip(route.points,route.points.dropFirst()) {
                samples.append(CGPoint(x:(a.x+b.x)/2,y:(a.y+b.y)/2))
            }
            return samples.map { CGPoint(x:window.minX+$0.x,y:window.minY+$0.y) }
        }
        let target = local.offsetBy(dx: window.minX, dy: window.minY)
        let mid = CGPoint(x: target.midX, y: target.midY)
        guard shape == .box else { return [mid] }
        let inner = target.insetBy(dx: 1, dy: 1)
        return [mid, CGPoint(x: inner.minX, y: inner.minY), CGPoint(x: inner.maxX, y: inner.minY),
                CGPoint(x: inner.minX, y: inner.maxY), CGPoint(x: inner.maxX, y: inner.maxY)]
    }

    // The panel's content view uses the same top-left origin as the image.
    func outline() -> NSBezierPath {
        let mark = local.offsetBy(dx: -panel.minX, dy: -panel.minY)
        switch shape {
        case .path:
            return route?.outline() ?? NSBezierPath()
        case .circle:
            return NSBezierPath(ovalIn: mark.insetBy(dx: -16, dy: -16))
        case .box:
            let clip = CGRect(origin: .zero, size: panel.size).insetBy(dx: 3, dy: 3)
            let area = mark.insetBy(dx: -4, dy: -4).intersection(clip)
            let r = min(8, area.height/3, area.width/3)
            return NSBezierPath(roundedRect: area, xRadius: r, yRadius: r)
        case .arrow:
            let dx: CGFloat = local.minX < window.width/2 ? 1 : -1
            let dy: CGFloat = local.minY < window.height/2 ? 1 : -1
            let tip = CGPoint(x: mark.minX+5*dx, y: mark.minY+5*dy)
            let length = min(panel.width, panel.height)-10
            let path = NSBezierPath()
            path.move(to: CGPoint(x: tip.x + length*dx, y: tip.y + length*dy))
            path.line(to: tip)
            path.move(to: CGPoint(x: tip.x + 12*dx, y: tip.y))
            path.line(to: tip)
            path.line(to: CGPoint(x: tip.x, y: tip.y + 12*dy))
            path.lineCapStyle = .round
            path.lineJoinStyle = .round
            return path
        }
    }
}

// Report an actual painted, non-occluded guide at most once. Continue pumping
// the event loop only while this same local owner still holds the lease.
func maintainGuide(now: () -> TimeInterval, stillCurrent: () -> Bool,
                   painted: () -> Bool, onPaint: () -> Bool, advance: (TimeInterval) -> Void) -> Bool {
    let start = now()
    var shown = false
    while true {
        let elapsed = now() - start
        guard elapsed >= 0, elapsed < 1.25, stillCurrent() else { return shown }
        if !shown && painted() {
            guard onPaint() else { return false }
            shown = true
        }
        advance(elapsed)
    }
}

private final class GuidePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class GuideStroke: NSView {
    var guide: PixelGuide?
    private(set) var drew = false
    override var isFlipped: Bool { true }
    override func draw(_ dirtyRect: NSRect) {
        let area = bounds.insetBy(dx: 5, dy: 5)
        let radius = min(10, area.height / 2)
        let path = guide?.outline() ?? NSBezierPath(roundedRect: area, xRadius: radius, yRadius: radius)
        guard !path.isEmpty else { return }
        NSColor(srgbRed: 0.12, green: 0.095, blue: 0.15, alpha: 0.78).setStroke()
        path.lineWidth = 4.5
        path.stroke()
        NSColor(srgbRed: 1.0, green: 0.82, blue: 0.46, alpha: 1).setStroke()
        path.lineWidth = 2.5
        path.stroke()
        drew = true
    }
}

// The helper owns the panel and removes it on lease loss, takeover or exit.
@MainActor
func indicateControl(_ frame: CGRect, guide: PixelGuide? = nil,
                     onPaint: () -> Bool, stillCurrent: () -> Bool) -> Bool {
    let app = NSApplication.shared
    guard app.setActivationPolicy(.accessory), let primary = NSScreen.screens.first,
          let region = guide?.panelBounds(primaryHeight: primary.frame.height) ??
                       guideBounds(frame, primaryHeight: primary.frame.height),
          NSScreen.screens.contains(where: { guide == nil ? $0.frame.intersects(region) : $0.frame.contains(region) }),
          stillCurrent() else { return false }
    let panel = GuidePanel(contentRect: region, styleMask: [.borderless, .nonactivatingPanel],
                           backing: .buffered, defer: false)
    panel.isReleasedWhenClosed = false
    panel.isOpaque = false
    panel.hasShadow = false
    panel.backgroundColor = .clear
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.level = .floating
    panel.collectionBehavior = [.fullScreenAuxiliary, .transient, .ignoresCycle]
    let stroke = GuideStroke(frame: NSRect(origin: .zero, size: region.size))
    stroke.guide = guide
    panel.contentView = stroke
    panel.setFrame(region, display: true)
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    guard guide == nil || panel.frame == region, stillCurrent() else { return false }
    panel.orderFrontRegardless()
    defer { panel.orderOut(nil) }
    guard panel.isVisible else { return false }
    panel.displayIfNeeded()
    return maintainGuide(now: { ProcessInfo.processInfo.systemUptime },
                         stillCurrent: { panel.isVisible && (guide == nil || panel.frame == region) && stillCurrent() },
                         painted: { stroke.drew && panel.occlusionState.contains(.visible) },
                         onPaint: onPaint) { elapsed in
        if !reduceMotion {
            panel.alphaValue = CGFloat(min(1, (1.25 - elapsed) / 0.18))
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04))
    }
}
