import AppKit
import CoreGraphics
import Foundation

// The caller submits one gesture. It cannot request a persistent button-down,
// freehand sequence, modifier, window switch, timing, or independent release.
struct PointerGesture {
    enum Kind: String { case hover, rightClick = "right_click", doubleClick = "double_click", drag }
    let kind: Kind
    let start: CGPoint
    let destination: CGPoint?

    init?(_ input: [String:Any], size: CGSize) {
        func number(_ key: String) -> CGFloat? {
            guard let n = input[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
                  n.doubleValue.isFinite else { return nil }
            return CGFloat(n.doubleValue)
        }
        func point(_ x: String, _ y: String) -> CGPoint? {
            guard let x = number(x), let y = number(y),
                  x >= 0, y >= 0, x < size.width, y < size.height else { return nil }
            return CGPoint(x: x, y: y)
        }
        guard let action = input["action"] as? String, let kind = Kind(rawValue: action),
              size.width.isFinite, size.height.isFinite, let start = point("x","y") else { return nil }
        self.kind = kind
        self.start = start
        if kind == .drag {
            guard let end = point("toX","toY"),
                  (6...480).contains(hypot(end.x-start.x, end.y-start.y)) else { return nil }
            destination = end
        } else {
            guard input["toX"] == nil, input["toY"] == nil else { return nil }
            destination = nil
        }
    }

    // Keep every point on the same straight segment. A drag includes the
    // destination exactly once and never exposes its intermediate points.
    var path: [CGPoint] {
        guard let end = destination else { return [] }
        let dx = end.x-start.x, dy = end.y-start.y
        let count = max(5, Int(ceil(hypot(dx,dy)/24)))
        return (1...count).map { index in
            if index == count { return end }
            let t = CGFloat(index)/CGFloat(count)
            let progress = t*t*(3-2*t)
            return CGPoint(x:start.x+dx*progress, y:start.y+dy*progress)
        }
    }
}

// All coordinates below are relative to the selected window. The real
// driver prepares release before sending down. No driver method may call exit
// with a held button, including on revoked grants or a changed foreground app.
@MainActor
protocol PointerDriver {
    var now: TimeInterval { get }
    var doubleClickInterval: TimeInterval { get }
    func failure(at point: CGPoint) -> String?
    func visible(at point: CGPoint) -> Bool
    func pixelsStillMatch() async -> Bool
    func hover(at point: CGPoint) -> Bool
    func down(at point: CGPoint, right: Bool, clicks: Int) -> Bool
    func drag(to point: CGPoint) -> Bool
    func release(at point: CGPoint)
    func pause(_ seconds: TimeInterval)
}

@MainActor
func runPointer(_ gesture: PointerGesture, _ driver: PointerDriver) async -> String? {
    let start = gesture.start
    let interrupted = "POINTER_INTERRUPTED"
    func partial(_ reason: String) -> String {
        reason == "USER_TAKEOVER" || reason == "FOCUS_CHANGED" ? reason : interrupted
    }
    func click(right: Bool, count: Int) -> Bool {
        guard driver.down(at:start, right:right, clicks:count) else { return false }
        defer { driver.release(at:start) }
        driver.pause(0.016)
        return true
    }

    let path = gesture.path
    guard path.allSatisfy({ driver.visible(at:$0) }) else { return "TARGET_WINDOW_NOT_FOCUSED" }
    if let error = driver.failure(at:start) { return error }
    switch gesture.kind {
    case .hover:
        return driver.hover(at:start) ? nil : "EVENT_FAILED"
    case .rightClick:
        return click(right:true, count:1) ? nil : "EVENT_FAILED"
    case .doubleClick:
        let began = driver.now
        let interval = min(0.5,driver.doubleClickInterval)
        guard interval >= 0.075 else { return "ACTION_DENIED" }
        guard click(right:false, count:1) else { return "EVENT_FAILED" }
        driver.pause(0.025)
        // A menu, sheet, newly selected row or different control must never
        // inherit the second click. Check both the window and a fresh image.
        if let reason = driver.failure(at:start) { return partial(reason) }
        guard await driver.pixelsStillMatch() else { return interrupted }
        if let reason = driver.failure(at:start) { return partial(reason) }
        guard driver.now >= began, driver.now-began < interval else { return interrupted }
        return click(right:false, count:2) ? nil : interrupted
    case .drag:
        let began = driver.now
        var last = start
        guard driver.down(at:start, right:false, clicks:1) else { return "EVENT_FAILED" }
        defer { driver.release(at:last) }
        let duration = min(0.22, max(0.09, Double(path.count)*0.012))
        for (i, point) in path.enumerated() {
            let expected = began + duration * Double(i+1) / Double(path.count)
            let wait = expected-driver.now
            if wait > 0 { driver.pause(wait) }
            if let reason = driver.failure(at:point) { return partial(reason) }
            guard driver.now >= began, driver.now-began < 0.60,
                  driver.drag(to:point) else { return interrupted }
            last = point
        }
        return nil
    }
}

// Route every button pair to the original application, even when releasing
// after a change of focus. Never synthesize a global button-up on takeover.
@MainActor
final class WindowPointerDriver: PointerDriver {
    private let source: CGEventSource
    private let app: NSRunningApplication
    private let window: Int64
    private let origin: CGPoint
    private let validate: (CGPoint) -> String?
    private let belongs: (CGPoint) -> Bool
    private let recapture: () async -> Bool
    private var pendingRelease: CGEvent?

    init?(app: NSRunningApplication, window: Int, origin: CGPoint,
          validate: @escaping (CGPoint) -> String?,
          belongs: @escaping (CGPoint) -> Bool,
          recapture: @escaping () async -> Bool) {
        guard let source = CGEventSource(stateID:.privateState) else { return nil }
        source.localEventsSuppressionInterval = 0
        self.source = source
        self.app = app
        self.window = Int64(window)
        self.origin = origin
        self.validate = validate
        self.belongs = belongs
        self.recapture = recapture
    }

    var now: TimeInterval { ProcessInfo.processInfo.systemUptime }
    var doubleClickInterval: TimeInterval { NSEvent.doubleClickInterval }
    func pause(_ seconds: TimeInterval) { usleep(useconds_t(min(0.1, max(0,seconds))*1_000_000)) }
    private func global(_ point: CGPoint) -> CGPoint { CGPoint(x:origin.x+point.x, y:origin.y+point.y) }
    func failure(at point: CGPoint) -> String? {
        if app.isTerminated || !app.isActive { return "FOCUS_CHANGED" }
        return validate(global(point))
    }
    func visible(at point: CGPoint) -> Bool { belongs(global(point)) }
    func pixelsStillMatch() async -> Bool { await recapture() }

    private func event(_ type: CGEventType, at point: CGPoint, right: Bool = false,
                       clicks: Int = 0) -> CGEvent? {
        guard let event = CGEvent(mouseEventSource:source, mouseType:type,
                                  mouseCursorPosition:global(point), mouseButton:right ? .right : .left)
        else { return nil }
        event.flags = []
        event.setIntegerValueField(.mouseEventClickState, value:Int64(clicks))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value:window)
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value:window)
        return event
    }

    func hover(at point: CGPoint) -> Bool {
        guard let move = event(.mouseMoved, at:point), !app.isTerminated else { return false }
        move.post(tap:.cghidEventTap)
        return true
    }

    func down(at point: CGPoint, right: Bool, clicks: Int) -> Bool {
        guard pendingRelease == nil,
              let down = event(right ? .rightMouseDown : .leftMouseDown, at:point, right:right, clicks:clicks),
              let up = event(right ? .rightMouseUp : .leftMouseUp, at:point, right:right, clicks:clicks),
              !app.isTerminated else { return false }
        pendingRelease = up
        down.postToPid(app.processIdentifier)
        return true
    }

    func drag(to point: CGPoint) -> Bool {
        guard pendingRelease != nil, let movement = event(.leftMouseDragged, at:point), !app.isTerminated
        else { return false }
        movement.postToPid(app.processIdentifier)
        return true
    }

    func release(at point: CGPoint) {
        guard let up = pendingRelease else { return }
        pendingRelease = nil
        guard !app.isTerminated else { return }
        up.location = global(point)
        up.postToPid(app.processIdentifier)
    }
}
