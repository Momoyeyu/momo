import AppKit

// AX coordinates start at the top-left of the primary display. AppKit uses
// the bottom-left of that display, even when the selected window is elsewhere.
func guideBounds(_ target: CGRect, primaryHeight: CGFloat) -> CGRect? {
    guard primaryHeight.isFinite, primaryHeight > 0, target.origin.x.isFinite, target.origin.y.isFinite,
          target.width >= 2, target.height >= 2, target.width <= 1200, target.height <= 400 else { return nil }
    return CGRect(x: target.minX, y: primaryHeight - target.maxY,
                  width: target.width, height: target.height).insetBy(dx: -9, dy: -9)
}

// A visible mark has only a fixed outline. No application-supplied text,
// custom paths, fills, display coordinates, or mouse events enter its drawing.
struct PixelGuide {
    private enum Shape: String { case circle, arrow, box }
    private let shape: Shape
    private let window: CGRect
    private let panel: CGRect
    let local: CGRect

    init?(_ input: [String: Any], window: CGRect) {
        func number(_ key: String) -> CGFloat? {
            guard let value = input[key] as? NSNumber,
                  CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite else { return nil }
            return CGFloat(value.doubleValue)
        }
        guard let name = input["shape"] as? String, let shape = Shape(rawValue: name),
              let x = number("x"), let y = number("y"),
              window.minX.isFinite, window.minY.isFinite, window.width.isFinite, window.height.isFinite,
              min(window.width, window.height) >= 20,
              x >= 0, y >= 0, x < window.width, y < window.height else { return nil }
        self.window = window
        self.shape = shape
        let available = CGRect(origin: .zero, size: window.size)
        if shape == .box {
            guard let w = number("width"), let h = number("height"),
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
                         stillCurrent: { panel.isVisible && stillCurrent() },
                         painted: { stroke.drew && panel.occlusionState.contains(.visible) },
                         onPaint: onPaint) { elapsed in
        if !reduceMotion {
            panel.alphaValue = CGFloat(min(1, (1.25 - elapsed) / 0.18))
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04))
    }
}
