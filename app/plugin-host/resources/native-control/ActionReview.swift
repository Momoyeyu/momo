import AppKit
import Foundation

// This is an explicit handoff, not a grant. Only the fixed reason leaves the
// helper. No page text, recipient, amount, editor value or model argument can
// approve a later action. A new attempt must supply fresh local evidence.
enum PlayerReview: String {
    case send = "REVIEW_SEND"
    case delete = "REVIEW_DELETE"
    case payment = "REVIEW_PAYMENT"
}

struct CommitControl {
    let kind: PlayerReview
    let returnShortcut: Bool
    let modifiedShortcut: Bool

    static let roles = [kAXButtonRole, kAXMenuItemRole, "AXLink"]
    private static let sends: Set<String> = [
        "send", "send now", "send message", "send email", "send mail", "send reply", "send invitation",
        "post", "post now", "post comment", "publish", "publish now", "share now",
        "发送", "發送", "立即发送", "确认发送", "发送消息", "发送邮件", "发送邀请",
        "傳送", "立即傳送", "傳送訊息", "发布", "發佈", "立即发布", "确认发布", "确认转发",
        "送信", "送信する", "今すぐ送信", "メッセージを送信", "メールを送信",
        "投稿", "投稿する", "ポストする", "公開する",
    ]
    private static let erases: Set<String> = [
        "permanently delete", "delete permanently", "delete forever", "delete now", "confirm deletion",
        "empty trash", "empty bin", "erase all content and settings", "delete account", "delete project",
        "永久删除", "永久刪除", "彻底删除", "徹底刪除", "确认删除", "確認刪除", "立即删除",
        "清空废纸篓", "清空回收站", "清倒垃圾桶", "删除账号", "删除账户", "删除项目",
        "完全に削除", "完全に削除する", "永久に削除", "今すぐ削除", "ゴミ箱を空にする", "アカウントを削除",
    ]
    private static let payments: Set<String> = [
        "pay", "pay now", "confirm payment", "submit payment", "complete payment", "pay invoice",
        "confirm purchase", "place order", "place your order", "submit order", "confirm order",
        "send money", "transfer now", "confirm transfer", "buy now", "order and pay",
        "支付", "付款", "立即支付", "确认支付", "確認支付", "立即付款", "确认付款", "確認付款",
        "确认购买", "確認購買", "立即购买", "提交订单", "提交訂單", "确认下单", "确认转账", "確認轉帳",
        "注文を確定", "注文を確定する", "購入を確定", "購入を確定する", "支払う",
        "今すぐ支払う", "支払いを確定", "決済する", "送金する", "送金を確定",
    ]
    private static let shortcuts = [
        "(enter)", "(return)", "↵", "↩", "⏎", "(ctrl+enter)", "(cmd+enter)", "(⌘enter)",
        "(⌘return)", "⌘↩", "⌘↵", "⌘⏎", "(s)", "(d)",
    ].sorted { $0.count > $1.count }

    init?(role: String, caption: String?, enabled: Bool) {
        guard enabled, Self.roles.contains(role), let caption, caption.unicodeScalars.count <= 96,
              var label = locateQuery(caption.precomposedStringWithCompatibilityMapping) else { return nil }
        let shortcut = Self.shortcuts.first { label.hasSuffix($0) }
        returnShortcut = ["(enter)", "(return)", "↵", "↩", "⏎"].contains(shortcut ?? "")
        modifiedShortcut = shortcut != nil && !returnShortcut
        if let shortcut { label = label.dropLast(shortcut.count).trimmingCharacters(in:.whitespaces) }
        // Generic link/menu titles can be navigation or text editing. An
        // explicit final commitment is stronger evidence than a bare verb.
        if Self.erases.contains(label) ||
            (role == kAXButtonRole && ["delete", "删除", "刪除", "削除", "削除する"].contains(label)) {
            kind = .delete
        } else if Self.payments.contains(label) || Self.isPaymentWithAmount(label) {
            guard role != "AXLink" || !["pay","付款","支付","buy now","立即购买"].contains(label) else { return nil }
            kind = .payment
        } else if Self.sends.contains(label), role != "AXLink" {
            kind = .send
        } else { return nil }
    }

    private static func isPaymentWithAmount(_ label: String) -> Bool {
        let amount = #"(?:[$¥€£]|usd|cny|jpy|eur|gbp)?\s?[0-9]{1,10}(?:[.,][0-9]{1,3}){0,4}\s?(?:元|円|usd|cny|jpy|eur|gbp)?"#
        let expression = #"^(?:(?:pay|支付|立即支付|确认支付|付款|立即付款|确认付款)\s?"# +
            amount + "|" + amount + #"(?:を支払う|を決済する))$"#
        return label.range(of:expression,options:.regularExpression) != nil
    }
}

// A Return key can commit a dialog or chat even though the focused field
// itself has no visible action. Use actual AX relationships, never page prose.
func keyReview(_ key: String, role: String, subrole: String = "", identifier: String = "",
               focused: CommitControl? = nil, primary: CommitControl? = nil,
               adjacent: @autoclosure () -> CommitControl? = nil) -> PlayerReview? {
    let editor = [kAXTextAreaRole, kAXTextFieldRole, kAXComboBoxRole, kAXSearchFieldSubrole].contains(role)
    if key == "delete" || key == "backspace" {
        return !editor && (focused?.kind == .delete || primary?.kind == .delete) ? .delete : nil
    }
    guard key == "enter" else { return nil }
    if let focused { return focused.kind }
    let id = identifier.prefix(64).lowercased().filter { !" _-".contains($0) }
    if subrole == kAXSearchFieldSubrole || role == kAXSearchFieldSubrole || role == kAXComboBoxRole ||
        ["search","searchfield","searchinput","addressbar","urlbar","locationbar","omnibox"].contains(id) {
        return nil
    }
    if let primary, !primary.modifiedShortcut, role != kAXTextAreaRole { return primary.kind }
    // Multiline Return is normally an edit, including in a mail composer.
    guard editor, let send = adjacent() ?? primary, send.kind == .send, !send.modifiedShortcut else { return nil }
    let composer = ["chatinput","chateditor","messageinput","messagecomposer","messagetextfield",
                    "消息输入框","聊天输入框","メッセージ入力欄"].contains(id)
    return (send.returnShortcut || composer) ? .send : nil
}

// The adapter is strictly local. It only inspects the matched control, its
// short ancestor chain, or the focused field and a bounded local button group.
struct ActionReview {
    let pid: pid_t
    let window: AXUIElement

    private func owned(_ item: AXUIElement) -> Bool {
        var owner: pid_t = 0
        _ = AXUIElementSetMessagingTimeout(item,0.045)
        guard AXUIElementGetPid(item,&owner) == .success, owner == pid else { return false }
        if CFEqual(item,window) { return true }
        guard let root = axElement(axAttribute(item,kAXWindowAttribute)) else { return false }
        return CFEqual(root,window)
    }

    private func control(_ item: AXUIElement, role: String) -> CommitControl? {
        guard CommitControl.roles.contains(role), axAttribute(item,kAXEnabledAttribute) as? Bool == true else { return nil }
        let title = axAttribute(item,kAXTitleAttribute) as? String
        let caption = title?.isEmpty == false ? title : axAttribute(item,kAXDescriptionAttribute) as? String
        return CommitControl(role:role, caption:caption, enabled:true)
    }

    private func target(_ node: AXUIElement) -> CommitControl? {
        var item = node
        for _ in 0..<5 {
            guard owned(item), !CFEqual(item,window), let role = axAttribute(item,kAXRoleAttribute) as? String
            else { return nil }
            if CommitControl.roles.contains(role) { return control(item,role:role) }
            if [kAXTextFieldRole,kAXTextAreaRole,kAXComboBoxRole,kAXCheckBoxRole].contains(role) { return nil }
            guard let parent = axElement(axAttribute(item,kAXParentAttribute)) else { return nil }
            item = parent
        }
        return nil
    }

    func activation(_ item: AXUIElement) -> PlayerReview? { target(item)?.kind }

    private func sibling(_ field: AXUIElement) -> CommitControl? {
        guard let group = axElement(axAttribute(field,kAXParentAttribute)), owned(group),
              axAttribute(group,kAXRoleAttribute) as? String == kAXGroupRole else { return nil }
        var count = 0
        var raw: CFArray?
        let key = kAXChildrenAttribute as CFString
        guard AXUIElementGetAttributeValueCount(group,key,&count) == .success, (2...8).contains(count),
              AXUIElementCopyAttributeValues(group,key,0,count,&raw) == .success,
              let items = raw as? [AXUIElement], items.contains(where:{ CFEqual($0,field) }) else { return nil }
        var send: CommitControl?
        for item in items where !CFEqual(item,field) {
            guard owned(item), let role = axAttribute(item,kAXRoleAttribute) as? String else { return nil }
            if [kAXTextFieldRole,kAXTextAreaRole,kAXComboBoxRole].contains(role) { return nil }
            if role == kAXButtonRole, let button = control(item, role:role) {
                guard button.kind == .send, send == nil else { return nil }
                send = button
            }
        }
        return send
    }

    func key(_ name: String) -> PlayerReview? {
        guard ["enter","delete","backspace"].contains(name) else { return nil }
        let app = AXUIElementCreateApplication(pid)
        _ = AXUIElementSetMessagingTimeout(app,0.045)
        guard let item = axElement(axAttribute(app,kAXFocusedUIElementAttribute)), owned(item),
              let role = axAttribute(item,kAXRoleAttribute) as? String else { return nil }
        let editor = role == kAXTextFieldRole || role == kAXTextAreaRole
        if name != "enter" && editor { return nil }
        let focused = target(item)
        let primary = axElement(axAttribute(window,kAXDefaultButtonAttribute)).flatMap { target($0) }
        return keyReview(name, role:role, subrole:axAttribute(item,kAXSubroleAttribute) as? String ?? "",
                         identifier:editor ? axAttribute(item,kAXIdentifierAttribute) as? String ?? "" : "",
                         focused:focused, primary:primary,
                         adjacent:editor && focused == nil && (primary == nil || role == kAXTextAreaRole)
                            ? sibling(item) : nil)
    }
}
