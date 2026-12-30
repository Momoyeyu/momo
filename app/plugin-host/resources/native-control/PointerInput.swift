import AppKit
import CoreGraphics
import Foundation

// Tempo changes only spacing. Every speed retains the same proof, lease,
// takeover checks, crop, action limits and button-release guarantees.
enum ActionSpeed: String {
    case deliberate, balanced, fast

    init?(setting: Any?) {
        guard let setting else { self = .balanced; return }
        guard let name = setting as? String, let speed = ActionSpeed(rawValue:name) else { return nil }
        self = speed
    }

    var textDelay: UInt32 {
        switch self { case .deliberate: 24_000; case .balanced: 12_000; case .fast: 4_000 }
    }
    var clickDelay: TimeInterval {
        switch self { case .deliberate: 0.026; case .balanced: 0.016; case .fast: 0.010 }
    }
    var doubleGap: TimeInterval {
        switch self { case .deliberate: 0.042; case .balanced: 0.025; case .fast: 0.016 }
    }
    func dragDuration(_ count: Int) -> TimeInterval {
        switch self {
        case .deliberate: min(0.35, max(0.12, Double(count)*0.020))
        case .balanced: min(0.22, max(0.09, Double(count)*0.012))
        case .fast: min(0.13, max(0.06, Double(count)*0.008))
        }
    }
    func hoverDuration(_ distance: CGFloat) -> TimeInterval {
        switch self {
        case .deliberate: min(0.25, max(0.080, distance/1800))
        case .balanced: min(0.14, max(0.045, distance/3600))
        case .fast: min(0.055, max(0.020, distance/7800))
        }
    }
}

// Interpolate only inside the image actually delivered to the model. If the
// cursor is elsewhere, never sweep through another app on the way in.
func hoverOrigin(_ input: [String:Any], cursor: CGPoint, window: CGRect, target: CGPoint) -> CGPoint? {
    guard let bounds = input["motionBounds"] as? [String:Double],
          let x=bounds["x"], let y=bounds["y"], let w=bounds["width"], let h=bounds["height"],
          [x,y,w,h].allSatisfy(\.isFinite), w>0, h>0 else { return nil }
    let area=CGRect(x:x,y:y,width:w,height:h)
    let start=CGPoint(x:cursor.x-window.minX, y:cursor.y-window.minY)
    guard CGRect(origin:.zero,size:window.size).contains(area), area.contains(start), area.contains(target),
          (6...480).contains(hypot(start.x-target.x,start.y-target.y)) else { return nil }
    return start
}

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
        return Self.steps(from:start, to:end, count:count)
    }

    static func steps(from start: CGPoint, to end: CGPoint, count: Int) -> [CGPoint] {
        let dx = end.x-start.x, dy = end.y-start.y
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
    func failure(at point: CGPoint, activating: Bool) -> String?
    func visible(at point: CGPoint) -> Bool
    func pixelsStillMatch() async -> Bool
    func hover(at point: CGPoint) -> Bool
    func down(at point: CGPoint, right: Bool, clicks: Int) -> Bool
    func drag(to point: CGPoint) -> Bool
    func release(at point: CGPoint)
    func pause(_ seconds: TimeInterval)
}

@MainActor
func runPointer(_ gesture: PointerGesture, _ driver: PointerDriver, speed: ActionSpeed = .balanced,
                hoverFrom: CGPoint? = nil) async -> String? {
    let start = gesture.start
    let interrupted = "POINTER_INTERRUPTED"
    func partial(_ reason: String) -> String {
        reason == "USER_TAKEOVER" || reason == "FOCUS_CHANGED" ? reason : interrupted
    }
    func click(right: Bool, count: Int) -> Bool {
        guard driver.down(at:start, right:right, clicks:count) else { return false }
        defer { driver.release(at:start) }
        driver.pause(speed.clickDelay)
        return true
    }

    let path = gesture.path
    guard path.allSatisfy({ driver.visible(at:$0) }) else { return "TARGET_WINDOW_NOT_FOCUSED" }
    // A drag cancelled before the first move releases at its origin. Every
    // later point can likewise become the final drop after an interruption.
    // Right-click may execute a selected menu command. Only hovering
    // is movement without a button-down.
    let activates = gesture.kind != .hover
    if let error = driver.failure(at:start, activating:activates) { return error }
    switch gesture.kind {
    case .hover:
        guard let from = hoverFrom else { return driver.hover(at:start) ? nil : "EVENT_FAILED" }
        let duration = speed.hoverDuration(hypot(start.x-from.x, start.y-from.y))
        let steps = PointerGesture.steps(from:from, to:start, count:Int(ceil(duration*60)))
        guard driver.visible(at:from), steps.allSatisfy({ driver.visible(at:$0) })
        else { return "TARGET_WINDOW_NOT_FOCUSED" }
        let began = driver.now
        for (i, point) in steps.enumerated() {
            let wait = began + duration * Double(i+1) / Double(steps.count) - driver.now
            if wait > 0 { driver.pause(wait) }
            if let reason = driver.failure(at:point, activating:false) { return partial(reason) }
            guard driver.now >= began, driver.now-began < 0.60, driver.hover(at:point) else { return interrupted }
        }
        return nil
    case .rightClick:
        return click(right:true, count:1) ? nil : "EVENT_FAILED"
    case .doubleClick:
        let began = driver.now
        let interval = min(0.5,driver.doubleClickInterval)
        guard interval >= 0.075 else { return "ACTION_DENIED" }
        guard click(right:false, count:1) else { return "EVENT_FAILED" }
        driver.pause(speed.doubleGap)
        // A menu, sheet, newly selected row or different control must never
        // inherit the second click. Check both the window and a fresh image.
        if let reason = driver.failure(at:start, activating:true) { return partial(reason) }
        guard await driver.pixelsStillMatch() else { return interrupted }
        if let reason = driver.failure(at:start, activating:true) { return partial(reason) }
        guard driver.now >= began, driver.now-began < interval else { return interrupted }
        return click(right:false, count:2) ? nil : interrupted
    case .drag:
        let began = driver.now
        var last = start
        guard driver.down(at:start, right:false, clicks:1) else { return "EVENT_FAILED" }
        defer { driver.release(at:last) }
        let duration = speed.dragDuration(path.count)
        for (i, point) in path.enumerated() {
            let expected = began + duration * Double(i+1) / Double(path.count)
            let wait = expected-driver.now
            if wait > 0 { driver.pause(wait) }
            if let reason = driver.failure(at:point, activating:true) { return partial(reason) }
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
    private let validate: (CGPoint, Bool) -> String?
    private let belongs: (CGPoint) -> Bool
    private let recapture: () async -> Bool
    private var pendingRelease: CGEvent?

    init?(app: NSRunningApplication, window: Int, origin: CGPoint,
          validate: @escaping (CGPoint, Bool) -> String?,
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
    func failure(at point: CGPoint, activating: Bool) -> String? {
        if app.isTerminated || !app.isActive { return "FOCUS_CHANGED" }
        return validate(global(point), activating)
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
