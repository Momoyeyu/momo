import AppKit

// AX coordinates start at the top-left of the primary display. AppKit uses
// the bottom-left of that display, even when the selected window is elsewhere.
func guideBounds(_ target: CGRect, primaryHeight: CGFloat) -> CGRect? {
    guard primaryHeight.isFinite, primaryHeight > 0, target.origin.x.isFinite, target.origin.y.isFinite,
          target.width >= 2, target.height >= 2, target.width <= 1200, target.height <= 400 else { return nil }
    return CGRect(x: target.minX, y: primaryHeight - target.maxY,
                  width: target.width, height: target.height).insetBy(dx: -9, dy: -9)
}

private final class GuidePanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class GuideStroke: NSView {
    override func draw(_ dirtyRect: NSRect) {
        let area = bounds.insetBy(dx: 5, dy: 5)
        let radius = min(10, area.height / 2)
        let path = NSBezierPath(roundedRect: area, xRadius: radius, yRadius: radius)
        NSColor(srgbRed: 0.12, green: 0.095, blue: 0.15, alpha: 0.78).setStroke()
        path.lineWidth = 4.5
        path.stroke()
        NSColor(srgbRed: 1.0, green: 0.82, blue: 0.46, alpha: 1).setStroke()
        path.lineWidth = 2.5
        path.stroke()
    }
}

// The helper is the only owner of this panel. The model cannot choose a
// rectangle, supply text, move the mouse or keep an overlay alive after exit.
@MainActor
func indicateControl(_ frame: CGRect, stillCurrent: () -> Bool) -> Bool {
    let app = NSApplication.shared
    guard app.setActivationPolicy(.accessory), let primary = NSScreen.screens.first,
          let region = guideBounds(frame, primaryHeight: primary.frame.height),
          NSScreen.screens.contains(where: { $0.frame.intersects(region) }), stillCurrent() else { return false }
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
    panel.contentView = GuideStroke(frame: NSRect(origin: .zero, size: region.size))
    panel.setFrame(region, display: true)
    let reduceMotion = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion
    guard stillCurrent() else { return false }
    panel.orderFrontRegardless()
    defer { panel.orderOut(nil) }
    guard panel.isVisible else { return false }
    let start = ProcessInfo.processInfo.systemUptime
    while true {
        let elapsed = ProcessInfo.processInfo.systemUptime - start
        if elapsed >= 1.25 || !stillCurrent() { break }
        if !reduceMotion {
            panel.alphaValue = CGFloat(min(1, (1.25 - elapsed) / 0.18))
        }
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.04))
    }
    return true
}
