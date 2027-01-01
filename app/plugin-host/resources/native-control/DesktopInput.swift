import AppKit
import CoreGraphics
import Foundation

// The host retains this receipt for one observation. It contains no key codes,
// typed text, window title or AX values. Mouse jitter alone is not a takeover.
struct InputSample {
    let events: [UInt32]
    let moves: UInt32
    let held: Bool

    static func current() -> InputSample {
        let hid = CGEventSourceStateID.hidSystemState
        let types: [CGEventType] = [
            .keyDown, .keyUp, .flagsChanged, .scrollWheel, .leftMouseDown, .leftMouseUp,
            .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
            .leftMouseDragged, .rightMouseDragged, .otherMouseDragged,
        ]
        let modifiers: CGEventFlags = [.maskControl, .maskShift, .maskAlternate, .maskCommand, .maskSecondaryFn]
        let held = !CGEventSource.flagsState(hid).intersection(modifiers).isEmpty ||
            [CGMouseButton.left, .right, .center].contains { CGEventSource.buttonState(hid, button: $0) }
        return InputSample(events: types.map { CGEventSource.counterForEventType(hid, eventType: $0) },
                           moves: CGEventSource.counterForEventType(hid, eventType: .mouseMoved), held: held)
    }

    var neutral: Bool { !held && events.contains(where: { $0 != 0 }) }

    func permits(_ current: InputSample) -> Bool {
        neutral && current.neutral && current.events == events && current.moves &- moves < 3
    }

    var stamp: String { ControlState.identity(events.map(String.init)) }
}

struct DesktopProof {
    let activity: InputSample
    let context: String
    let focus: String?

    // Only structural metadata is compared. In particular, never read a
    // focused text field's AXValue or accessibility description.
    static func keyboardTarget(_ pid: pid_t, window: AXUIElement) -> String? {
        let app = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(app, 0.15)
        guard let item = axElement(axAttribute(app, kAXFocusedUIElementAttribute)) else { return nil }
        _ = AXUIElementSetMessagingTimeout(item, 0.15)
        var owner: pid_t = 0
        guard AXUIElementGetPid(item, &owner) == .success, owner == pid,
              CFEqual(item, window) || axElement(axAttribute(item, kAXWindowAttribute)).map({ CFEqual($0, window) }) == true,
              let role = axAttribute(item, kAXRoleAttribute) as? String else { return nil }
        let subrole = axAttribute(item, kAXSubroleAttribute) as? String ?? ""
        guard subrole != kAXSecureTextFieldSubrole, role != kAXSecureTextFieldSubrole else { return nil }
        let identifier = axAttribute(item, kAXIdentifierAttribute) as? String ?? ""
        let rect = axBounds(item)
        guard !identifier.isEmpty || rect != nil else { return nil }
        return ControlState.identity([role, subrole, identifier, String(describing: rect)])
    }

    func evidence(until end: InputSample) -> [String: Any] {
        guard activity.permits(end) else { return ["ready": false] }
        var receipt: [String: Any] = ["ready": true, "activity": activity.stamp,
                                     "moves": activity.moves, "context": context]
        if let focus { receipt["focus"] = focus }
        return receipt
    }

    func failure(_ proof: [String: Any], keyboard: Bool) -> String? {
        guard proof["ready"] as? Bool == true, activity.neutral,
              let moves = proof["moves"] as? UInt32, activity.moves &- moves < 3,
              proof["activity"] as? String == activity.stamp else { return "USER_TAKEOVER" }
        guard proof["context"] as? String == context else { return "STALE_OBSERVATION" }
        if keyboard {
            guard let focus, proof["focus"] as? String == focus else { return "FOCUS_CHANGED" }
        }
        return nil
    }
}

// A modifier belongs to this pair of events, never to a separate held key.
func desktopKey(_ name: String) -> (code: CGKeyCode, flags: CGEventFlags)? {
    let keys: [String: CGKeyCode] = [
        "enter": 36, "tab": 48, "shiftTab": 48, "escape": 53, "backspace": 51, "delete": 117,
        "left": 123, "right": 124, "up": 126, "down": 125, "home": 115, "end": 119,
        "pageUp": 116, "pageDown": 121, "address": 37, "back": 33, "forward": 30, "reload": 15,
    ]
    guard let code = keys[name] else { return nil }
    switch name {
    case "shiftTab": return (code, .maskShift)
    case "address", "back", "forward", "reload": return (code, .maskCommand)
    default: return (code, [])
    }
}

// Both axes use the same one-shot, pixel-scoped permission. Never synthesize
// Shift or a second wheel event to emulate horizontal movement.
struct DesktopWheel {
    let horizontal: Bool
    let delta: Int32

    init?(action: String, delta raw: Any?) {
        guard action == "scroll" || action == "scroll_horizontal",
              let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let amount = Int32(exactly: number.doubleValue),
              (-768...768).contains(amount), amount != 0 else { return nil }
        horizontal = action == "scroll_horizontal"
        delta = amount
    }

    func event(_ source: CGEventSource?) -> CGEvent? {
        CGEvent(scrollWheelEvent2Source: source, units: .pixel,
                wheelCount: horizontal ? 2 : 1, wheel1: horizontal ? 0 : delta,
                wheel2: horizontal ? delta : 0, wheel3: 0)
    }
}

// Quartz accepts UTF-16 units. Keep grapheme boundaries and bounded payloads,
// including mixed Japanese, Chinese, combining marks and emoji sequences.
func textChunks(_ text: String, limit: Int = 16) -> [[UniChar]]? {
    guard !text.isEmpty, text.unicodeScalars.count <= 500, limit > 0,
          !text.unicodeScalars.contains(where: { scalar in
              [.control, .lineSeparator, .paragraphSeparator].contains(scalar.properties.generalCategory)
          }) else { return nil }
    var chunks = [[UniChar]]()
    var next = [UniChar]()
    for character in text {
        let units = Array(String(character).utf16)
        guard units.count <= limit else { return nil }
        if next.count + units.count > limit {
            chunks.append(next)
            next.removeAll(keepingCapacity: true)
        }
        next.append(contentsOf: units)
    }
    if !next.isEmpty { chunks.append(next) }
    return chunks
}

func typeChunks(_ chunks: [[UniChar]], permitted: () -> Bool,
                post: ([UniChar]) -> Bool, pause: () -> Void) -> Bool {
    for (index, units) in chunks.enumerated() {
        if index > 0 { pause() }
        guard permitted(), post(units) else { return false }
    }
    return true
}

func postText(_ units: [UniChar], to pid: pid_t) -> Bool {
    guard let source = CGEventSource(stateID: .privateState),
          let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else { return false }
    source.localEventsSuppressionInterval = 0
    return units.withUnsafeBufferPointer { buffer in
        guard let address = buffer.baseAddress else { return false }
        for event in [down, up] {
            event.flags = []
            event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: address)
            event.postToPid(pid)
        }
        return true
    }
}
