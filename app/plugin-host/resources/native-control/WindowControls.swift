import AppKit
import CryptoKit
import Foundation

// Control identity never leaves the local host. Use structural fields,
// not a text value, to distinguish two controls bearing the same caption.
struct ControlState {
    let role: String
    let token: String
    let enabled: Bool
    let checked: Bool?
    // Internal traversal path for checking the same element after AXPress.
    // Never expose it in a receipt or accept it from the model.
    var path: [Int] = []
    // Matched AX label, retained only for local review. Never copy it into evidence.
    var caption: String?

    var evidence: [String: Any] {
        var result: [String: Any] = [
            "role": role, "controlToken": token, "enabled": enabled, "match": "unique",
        ]
        if let checked { result["checked"] = checked }
        return result
    }

    static func focusIdentity(_ role: String, _ subrole: String, _ identifier: String, _ rect: CGRect?) -> String {
        identity([role, subrole, identifier, String(describing: rect)])
    }

    static func identity(_ fields: [String]) -> String {
        var hash = SHA256()
        for field in fields {
            let bytes = Data(field.utf8)
            hash.update(data: Data("\(bytes.count):".utf8))
            hash.update(data: bytes)
        }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
}

enum ControlProbe<Node> {
    case children([Node])
    case match(ControlState)
    case otherControl, unavailable
}

enum ControlMatch<Node> {
    case unique(Node, ControlState)
    case missing, ambiguous, unavailable

    var evidence: [String: Any] {
        switch self {
        case .unique(_, let state): return state.evidence
        case .missing: return ["match": "missing"]
        case .ambiguous: return ["match": "ambiguous"]
        case .unavailable: return ["match": "unavailable"]
        }
    }
}

private enum ControlWalk {
    // Accommodate large, fast local trees without granting a longer walk
    // or carrying partial uniqueness across observations.
    static let nodes = 4096
    static let depth = 48
}

// A partial walk cannot establish uniqueness. Never accept the first result
// merely because the time, depth or node limit was reached.
func findControl<Node>(
    root: Node, limit: Int = ControlWalk.nodes, available: () -> Bool,
    controlChildren: (Node, Int) -> ControlProbe<Node> = { _, _ in .children([]) },
    inspect: (Node, [Int], Int) -> ControlProbe<Node>
) -> ControlMatch<Node> {
    guard limit > 0 else { return .unavailable }
    var pending: [(Node, [Int], Bool)] = [(root, [], true)]
    var remaining = min(limit, ControlWalk.nodes) - 1
    var found: ControlMatch<Node> = .missing
    while let (node, path, selectable) = pending.popLast() {
        guard available(), path.count <= ControlWalk.depth else { return .unavailable }
        let descendants: [Node]
        let probe = inspect(node, path, remaining)
        let allowChildren: Bool
        switch probe {
        case .children(let children):
            descendants = children
            allowChildren = selectable
        case .match, .otherControl:
            // Nested controls can disprove uniqueness, but must never become
            // new action targets, even below an intervening layout group.
            if case .match(let state) = probe {
                guard case .missing = found else { return .ambiguous }
                found = selectable ? .unique(node, state) : .unavailable
            }
            guard available(), case .children(let children) = controlChildren(node, remaining)
            else { return .unavailable }
            descendants = children
            allowChildren = false
        case .unavailable:
            return .unavailable
        }
        guard descendants.count <= remaining else { return .unavailable }
        remaining -= descendants.count
        for (index, child) in descendants.enumerated().reversed() {
            pending.append((child, path + [index], allowChildren))
        }
    }
    return available() ? found : .unavailable
}

enum ControlOperation {
    case press
    case setChecked(Bool)

    // Re-check the actual object after the tree walk. A checkbox whose
    // value changed meanwhile must not be toggled back to the old state.
    func needsPress(_ state: ControlState) -> Bool {
        guard state.enabled else { return false }
        switch self {
        case .press: return state.role == kAXButtonRole
        case .setChecked(let desired):
            guard state.role == kAXCheckBoxRole, let current = state.checked else { return false }
            return current != desired
        }
    }
}

// Only an observed postcondition can be verified. A successful AXPress on a
// button says nothing about whether its underlying task completed.
func applyControl(
    _ operation: ControlOperation, token: String, read: () -> ControlState?,
    press: () -> Bool, keepWaiting: () -> Bool
) -> [String: Any]? {
    guard let before = read(), before.token == token, before.enabled else { return nil }
    switch operation {
    case .press:
        guard before.role == kAXButtonRole, press() else { return nil }
        return ["executed": true, "verified": false]
    case .setChecked(let desired):
        guard before.role == kAXCheckBoxRole, let value = before.checked else { return nil }
        if value == desired {
            return ["executed": false, "verified": true, "checked": desired]
        }
        guard press() else { return nil }
        var result: [String: Any] = ["executed": true, "verified": false]
        repeat {
            guard let after = read(), after.token == token, after.role == before.role,
                  let checked = after.checked else { result["checked"] = nil; break }
            result["checked"] = checked
            if checked == desired { result["verified"] = true; break }
        } while keepWaiting()
        return result
    }
}

func axAttribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &raw) == .success else { return nil }
    return raw
}

func axBounds(_ element: AXUIElement) -> CGRect? {
    var origin = CGPoint.zero, size = CGSize.zero
    guard let position = axAttribute(element, kAXPositionAttribute),
          let dimensions = axAttribute(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(dimensions) == AXValueGetTypeID(),
          AXValueGetValue(position as! AXValue, .cgPoint, &origin),
          AXValueGetValue(dimensions as! AXValue, .cgSize, &size),
          origin.x.isFinite, origin.y.isFinite, size.width.isFinite, size.height.isFinite,
          size.width > 0, size.height > 0 else { return nil }
    return CGRect(origin: origin, size: size)
}

func axElement(_ item: CFTypeRef?) -> AXUIElement? {
    guard let item, CFGetTypeID(item) == AXUIElementGetTypeID() else { return nil }
    return (item as! AXUIElement)
}

private func children(_ node: AXUIElement, maximum: Int) -> ControlProbe<AXUIElement> {
    // Request only a bounded number of elements, even for a very large list.
    var count = 0
    let key = kAXChildrenAttribute as CFString
    let error = AXUIElementGetAttributeValueCount(node, key, &count)
    if error == .attributeUnsupported || error == .noValue { return .children([]) }
    guard error == .success, count >= 0, count <= maximum, count < ControlWalk.nodes else { return .unavailable }
    if count == 0 { return .children([]) }
    var raw: CFArray?
    // A single bounded copy avoids stitching together pages from different
    // trees. AX returns at most maxValues. Ask for one more to detect growth.
    guard AXUIElementCopyAttributeValues(node, key, 0, count + 1, &raw) == .success,
          let array = raw as? [AXUIElement], array.count == count else { return .unavailable }
    return .children(array)
}

struct WindowControls {
    let window: AXUIElement
    let pid: pid_t
    let bounds: CGRect
    let query: String

    func belongs(_ node: AXUIElement) -> Bool {
        var owner: pid_t = 0
        guard AXUIElementGetPid(node, &owner) == .success, owner == pid else { return false }
        if CFEqual(window, node) { return true }
        guard let parent = axElement(axAttribute(node, kAXWindowAttribute)) else { return false }
        return CFEqual(window, parent)
    }

    private func hit(_ item: AXUIElement, at frame: CGRect) -> Bool {
        // Checking the window alone would accept a button behind a sheet.
        var raw: AXUIElement?
        guard AXUIElementCopyElementAtPosition(AXUIElementCreateSystemWide(),
              Float(frame.midX), Float(frame.midY), &raw) == .success, var current = raw else { return false }
        for _ in 0..<5 {
            if CFEqual(current, item) { return true }
            guard !CFEqual(current, window), belongs(current),
                  let parent = axElement(axAttribute(current, kAXParentAttribute)) else { return false }
            current = parent
        }
        return false
    }

    func inspect(_ node: AXUIElement, path: [Int], remaining: Int) -> ControlProbe<AXUIElement> {
        _ = AXUIElementSetMessagingTimeout(node, 0.045)
        // Only descend from the focused root. Don't traverse editable fields,
        // windows belonging to other processes, or linked titles/documents.
        var owner: pid_t = 0
        guard AXUIElementGetPid(node, &owner) == .success, owner == pid,
              let role = axAttribute(node, kAXRoleAttribute) as? String else { return .unavailable }
        if [kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole, kAXStaticTextRole].contains(role) ||
            (role == kAXWindowRole && !CFEqual(node, window)) { return .children([]) }
        guard role == kAXCheckBoxRole || role == kAXButtonRole else {
            return children(node, maximum: remaining)
        }
        // Optional labels may be absent. A failed read could hide a duplicate.
        func label(_ key: String) -> String? {
            var value: CFTypeRef?
            switch AXUIElementCopyAttributeValue(node, key as CFString, &value) {
            case .attributeUnsupported, .noValue: return ""
            case .success: return value as? String
            default: return nil
            }
        }
        // Window chrome, e.g. close and minimize, isn't a content button.
        guard let subrole = label(kAXSubroleAttribute) else { return .unavailable }
        guard [kAXSwitchSubrole, kAXUnknownSubrole, ""].contains(subrole) else { return .children([]) }
        guard let title = label(kAXTitleAttribute) else { return .unavailable }
        var caption = locateQuery(title)
        if caption == nil {
            guard let description = label(kAXDescriptionAttribute) else { return .unavailable }
            caption = locateQuery(description)
        }
        guard let caption, caption == query else { return .otherControl }
        guard belongs(node), let frame = axBounds(node), bounds.contains(frame),
              hit(node, at: frame), let enabled = axAttribute(node, kAXEnabledAttribute) as? Bool
        else { return .unavailable }
        var checked: Bool?
        if role == kAXCheckBoxRole {
            guard let value = axAttribute(node, kAXValueAttribute) as? Int,
                  value == 0 || value == 1 else { return .unavailable }
            checked = value == 1
        }
        let identifier = axAttribute(node, kAXIdentifierAttribute) as? String ?? ""
        guard let heading = axAttribute(window, kAXTitleAttribute) as? String else { return .unavailable }
        let token = ControlState.identity([
            role, query, identifier, heading, String(describing: frame), String(describing: path),
        ])
        return .match(ControlState(role: role, token: token, enabled: enabled, checked: checked,
                                   path: path, caption: caption))
    }

    /// Read back only the exact object we just pressed, at its original
    /// path. A changed tree or replacement object cannot confirm the write.
    func readback(_ expected: AXUIElement, path: [Int], available: () -> Bool) -> ControlState? {
        var element = window
        for index in path {
            guard available(), index >= 0, index < ControlWalk.nodes else { return nil }
            var raw: CFArray?
            guard AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString,
                                                 index, 1, &raw) == .success,
                  let nodes = raw as? [AXUIElement], nodes.count == 1 else { return nil }
            element = nodes[0]
            _ = AXUIElementSetMessagingTimeout(element, 0.1)
        }
        guard CFEqual(element, expected), available(),
              case .match(let state) = inspect(element, path: path, remaining: 0), available()
        else { return nil }
        return state
    }

    func resolve(available: () -> Bool) -> ControlMatch<AXUIElement> {
        let start = DispatchTime.now().uptimeNanoseconds
        return findControl(root: window, available: {
            available() && DispatchTime.now().uptimeNanoseconds - start < 550_000_000
        }, controlChildren: children, inspect: inspect)
    }
}
