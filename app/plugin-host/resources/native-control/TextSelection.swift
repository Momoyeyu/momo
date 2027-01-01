import AppKit
import Foundation

// Never add or subtract a character index. Only use the editor's existing
// boundaries, zero and the natural end of the document. This also works
// with composed characters, combining marks, bidirectional text and emoji.
enum SelectionMode: String, CaseIterable {
    case all, start, end
    case extendStart = "extend_start", extendEnd = "extend_end"
    case collapseStart = "collapse_start", collapseEnd = "collapse_end"
}

struct SelectionState: Equatable {
    let count: Int
    let range: NSRange

    init?(count: Int, range: NSRange, ranges: [NSRange]? = nil) {
        guard (0...Int(Int32.max)).contains(count), range.location >= 0, range.location <= count,
              range.length >= 0, range.length <= count-range.location else { return nil }
        if let ranges, !(ranges == [range] || ranges.isEmpty && range.length == 0) { return nil }
        self.count = count
        self.range = range
    }

    func selecting(_ mode: SelectionMode) -> SelectionState {
        let start = range.location, end = range.location + range.length
        let target: NSRange
        switch mode {
        case .all: target = NSRange(location:0,length:count)
        case .start: target = NSRange(location:0,length:0)
        case .end: target = NSRange(location:count,length:0)
        case .extendStart: target = NSRange(location:0,length:end)
        case .extendEnd: target = NSRange(location:start,length:count-start)
        case .collapseStart: target = NSRange(location:start,length:0)
        case .collapseEnd: target = NSRange(location:end,length:0)
        }
        return SelectionState(count:count,range:target)!
    }

    func appending(units: Int) -> SelectionState? {
        guard (1...16).contains(units) else { return nil }
        return SelectionState(count:count-range.length+units,
                              range:NSRange(location:range.location+units,length:0))
    }

    func stamp(_ focus: String) -> String {
        ControlState.identity([focus,String(count),String(range.location),String(range.length)])
    }
}

func eligibleEditor(role: String, subrole: String, identifiers: [String],
                    enabled: Bool, focused: Bool, editable: Bool, selectionWritable: Bool) -> Bool {
    guard [kAXTextFieldRole,kAXTextAreaRole].contains(role),
          subrole.isEmpty || subrole == kAXSearchFieldSubrole,
          enabled, focused, editable, selectionWritable else { return false }
    return safeFieldNames(identifiers)
}

private func safeFieldNames(_ identifiers: [String]) -> Bool {
    for id in identifiers {
        guard id.unicodeScalars.count <= 256 else { return false }
        let normalized = id.precomposedStringWithCompatibilityMapping
        let compact = normalized.lowercased().filter { $0.isLetter || $0.isNumber }
        if ["password","passphrase","passcode","secret","apikey","accesskey","privatekey","authtoken",
            "securitycode","verificationcode","recoverycode","onetime","creditcard","cardnumber","cardexpiry",
            "otpcode","otppass","authcode","twofactor","mfacode","ccnumber","ccsecurity","cccvv","ccname",
            "cardholder","cvv","cvc","bankaccount","routingnumber","socialsecurity","pinentry","pininput",
            "密码","密碼","口令","验证码","驗證碼","密钥","银行卡","信用卡","身份证","パスワード","暗証番号",
            "認証コード","カード番号"].contains(where:{ compact.contains($0) }) { return false }
        let terms = normalized
            .replacingOccurrences(of:"([a-z0-9])([A-Z])",with:"$1 $2",options:.regularExpression)
            .replacingOccurrences(of:"([A-Z])([A-Z][a-z])",with:"$1 $2",options:.regularExpression)
            .lowercased().split { !$0.isLetter && !$0.isNumber }
        let sensitive = ["token","key","pin","otp","ssn","pwd","passwd","cvv","cvc","mfa","2fa"]
        if terms.contains(where:{ sensitive.contains(String($0)) }) ||
            sensitive.contains(where:{ compact.hasPrefix($0+"field") || compact.hasPrefix($0+"input") }) {
            return false
        }
    }
    return true
}

// A field's stable identity is separate from its position. A different AX
// rectangle is not sufficient proof that Tab moved to a different field.
// The destination is also checked as a focused, writable editor after Tab.
func traversalField(role: String, subrole: String, identifier: String, dom: String) -> String? {
    guard role == kAXTextFieldRole, subrole.isEmpty else { return nil }
    let key = (dom.isEmpty ? identifier : dom).trimmingCharacters(in:.whitespacesAndNewlines)
    guard !key.isEmpty else { return nil }
    return ControlState.identity(["field",key])
}

struct SelectionResult {
    let executed: Bool
    let actual: SelectionState
}

// Allow a single write to settle. Each read must prove the same editor and
// input lease. Any third state, lost focus or missing range ends the attempt.
private func selectionSettled(_ next: SelectionState, replacing current: SelectionState,
                              read: () -> SelectionState?, wait: () -> Void) -> Bool {
    for attempt in 0...8 {
        guard let observed = read() else { return false }
        if observed == next { return true }
        guard observed == current, attempt < 8 else { return false }
        wait()
    }
    return false
}

func selectText(_ mode: SelectionMode, observed: String, focus: String,
                read: () -> SelectionState?, write: (NSRange) -> Bool,
                wait: () -> Void = { usleep(5_000) }) -> SelectionResult? {
    guard let current = read(), current.stamp(focus) == observed else { return nil }
    let next = current.selecting(mode)
    guard read() == current else { return nil }
    if next != current && !write(next.range) { return nil }
    guard selectionSettled(next, replacing:current, read:read, wait:wait) else { return nil }
    return SelectionResult(executed:next != current, actual:next)
}

// A follow-up insertion may span several Quartz events. Wait briefly for the
// previous edit to settle but never repeat it or type through a moved caret.
func typeIntoSelection(_ chunks: [[UniChar]], observed: String, focus: String,
                       read: () -> SelectionState?, post: ([UniChar]) -> Bool,
                       pause: () -> Void, wait: () -> Void) -> Bool {
    guard !chunks.isEmpty, var current = read(), current.stamp(focus) == observed else { return false }
    for (index,chunk) in chunks.enumerated() {
        if index > 0 { pause() }
        guard let next = current.appending(units:chunk.count), read() == current, post(chunk) else { return false }
        guard selectionSettled(next, replacing:current, read:read, wait:wait) else { return false }
        current = next
    }
    return true
}

private func editorName(_ item: AXUIElement, _ key: String) -> String? {
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(item,key as CFString,&value) {
    case .attributeUnsupported, .noValue: return ""
    case .success: return value as? String
    default: return nil
    }
}

// Tab can be redirected by a page. Before posting it, bind the expected
// neighbour in AX order. Accept a direct sibling or a row consisting of
// one field and static labels. Never inspect field values or label text.
func adjacentField(to item: AXUIElement, in window: AXUIElement, pid: pid_t,
                   reverse: Bool, available: () -> Bool) -> [String:String]? {
    func role(_ node: AXUIElement) -> String? {
        var owner: pid_t = 0
        guard available(), AXUIElementGetPid(node,&owner) == .success, owner == pid else { return nil }
        _ = AXUIElementSetMessagingTimeout(node,0.045)
        return axAttribute(node,kAXRoleAttribute) as? String
    }
    func members(_ parent: AXUIElement, limit: Int) -> [AXUIElement]? {
        var count = 0
        var raw: CFArray?
        let key = kAXChildrenAttribute as CFString
        guard available(), AXUIElementGetAttributeValueCount(parent,key,&count) == .success,
              (1...limit).contains(count), available(),
              AXUIElementCopyAttributeValues(parent,key,0,count+1,&raw) == .success,
              let rows = raw as? [AXUIElement], rows.count == count else { return nil }
        return rows
    }
    func onlyField(_ rows: [AXUIElement]) -> AXUIElement? {
        var field: AXUIElement?
        for row in rows {
            guard let kind = role(row) else { return nil }
            if kind == kAXStaticTextRole { continue }
            guard kind == kAXTextFieldRole, field == nil else { return nil }
            field = row
        }
        return field
    }
    let direction = reverse ? -1 : 1
    var cursor = item
    for depth in 0...1 {
        guard available(), let parent = axElement(axAttribute(cursor,kAXParentAttribute)),
              let kind = role(parent), CFEqual(parent,window) || [kAXGroupRole,"AXWebArea","AXForm"].contains(kind),
              let rows = members(parent,limit:64) else { return nil }
        let current = rows.indices.filter { CFEqual(rows[$0],cursor) }
        guard current.count == 1 else { return nil }
        // A labelled field is sometimes exposed as one group per row.
        if depth == 0, kind == kAXGroupRole, rows.count <= 4,
           let single = onlyField(rows), CFEqual(single,item) {
            cursor = parent
            continue
        }
        var next = current[0]+direction
        for _ in 0..<4 {
            guard rows.indices.contains(next), let kind = role(rows[next]) else { return nil }
            if kind == kAXStaticTextRole { next += direction; continue }
            var field = rows[next]
            if kind == kAXGroupRole {
                guard let contents = members(field,limit:4), let single = onlyField(contents) else { return nil }
                field = single
            } else if kind != kAXTextFieldRole { return nil }
            guard !CFEqual(field,item), available(),
                  let scope = axElement(axAttribute(field,kAXWindowAttribute)), CFEqual(scope,window),
                  let subrole = editorName(field,kAXSubroleAttribute),
                  let identifier = editorName(field,kAXIdentifierAttribute),
                  let dom = editorName(field,kAXDOMIdentifierAttribute), available(),
                  safeFieldNames([identifier,dom]),
                  let name = traversalField(role:kAXTextFieldRole,subrole:subrole,identifier:identifier,dom:dom),
                  let bounds = axBounds(field), !bounds.isEmpty, available() else { return nil }
            // A repeated DOM ID is not a unique destination. Require the
            // same structural focus stamp as the post-key observation.
            return ["field":name, "focus":ControlState.focusIdentity(kAXTextFieldRole,subrole,identifier,bounds)]
        }
    }
    return nil
}

// Short-lived native reference only. No editable values, selected strings,
// descriptions, passwords or clipboard data are read. AXValue is queried
// only for writability, never fetched or set.
struct FocusedEditor {
    private let pid: pid_t
    private let window: AXUIElement
    private let item: AXUIElement
    let focus: String

    init?(pid: pid_t, window: AXUIElement, focus: String) {
        let app = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(app,0.045)
        guard let item = axElement(axAttribute(app,kAXFocusedUIElementAttribute)) else { return nil }
        _ = AXUIElementSetMessagingTimeout(item,0.045)
        self.pid = pid
        self.window = window
        self.item = item
        self.focus = focus
    }

    func destination(reverse: Bool, available: () -> Bool) -> [String:String]? {
        guard available(), active() else { return nil }
        return adjacentField(to:item,in:window,pid:pid,reverse:reverse,available:available)
    }

    private func writable(_ key: String) -> Bool {
        var allowed: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(item,key as CFString,&allowed) == .success && allowed.boolValue
    }

    private func active() -> Bool {
        let app = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(app,0.045)
        guard let field = axElement(axAttribute(app,kAXFocusedUIElementAttribute)), CFEqual(field,item),
              let owner = axElement(axAttribute(item,kAXWindowAttribute)), CFEqual(owner,window),
              let current = axElement(axAttribute(app,kAXFocusedWindowAttribute)), CFEqual(current,window),
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return false }
        return DesktopProof.keyboardTarget(pid,window:window) == focus
    }

    private func range(_ value: CFTypeRef?) -> NSRange? {
        guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
        let encoded = value as! AXValue
        var span = CFRange()
        guard AXValueGetType(encoded) == .cfRange, AXValueGetValue(encoded,.cfRange,&span) else { return nil }
        return NSRange(location:span.location,length:span.length)
    }

    func read(expectedField: String? = nil, captureField: ((String?) -> Void)? = nil) -> SelectionState? {
        guard active(), let role = axAttribute(item,kAXRoleAttribute) as? String,
              [kAXTextFieldRole,kAXTextAreaRole].contains(role),
              let subrole = editorName(item,kAXSubroleAttribute), let identifier = editorName(item,kAXIdentifierAttribute),
              let dom = editorName(item,kAXDOMIdentifierAttribute),
              eligibleEditor(role:role, subrole:subrole, identifiers:[identifier,dom],
                             enabled:axAttribute(item,kAXEnabledAttribute) as? Bool == true,
                             focused:axAttribute(item,kAXFocusedAttribute) as? Bool == true,
                             editable:writable(kAXValueAttribute),
                             selectionWritable:writable(kAXSelectedTextRangeAttribute)) else { return nil }
        guard let number = axAttribute(item,kAXNumberOfCharactersAttribute) as? NSNumber,
              CFGetTypeID(number) != CFBooleanGetTypeID(), let count = Int(exactly:number.doubleValue),
              let selection = range(axAttribute(item,kAXSelectedTextRangeAttribute)) else { return nil }
        var ranges: [NSRange]?
        var length = 0
        let key = kAXSelectedTextRangesAttribute as CFString
        switch AXUIElementGetAttributeValueCount(item,key,&length) {
        case .attributeUnsupported, .noValue: break
        case .success:
            guard length == 0 || length == 1 else { return nil }
            if length == 0 { ranges = [] }
            else {
                var raw: CFArray?
                guard AXUIElementCopyAttributeValues(item,key,0,1,&raw) == .success,
                      let values = raw as? [AnyObject], values.count == 1, let single = range(values[0])
                else { return nil }
                ranges = [single]
            }
        default: return nil
        }
        guard active(), let state = SelectionState(count:count,range:selection,ranges:ranges) else { return nil }
        let field = traversalField(role:role,subrole:subrole,identifier:identifier,dom:dom)
        if let expectedField, expectedField != field { return nil }
        captureField?(field)
        return state
    }

    func write(_ range: NSRange, permitted: () -> Bool) -> Bool {
        var span = CFRange(location:range.location,length:range.length)
        guard let encoded = AXValueCreate(.cfRange,&span), active(), permitted() else { return false }
        return AXUIElementSetAttributeValue(item,kAXSelectedTextRangeAttribute as CFString,encoded) == .success
    }
}
