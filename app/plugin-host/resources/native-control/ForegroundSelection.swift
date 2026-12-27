import AppKit
import CoreGraphics
import ScreenCaptureKit

// A separate action prevents older helpers from treating an unknown selector
// as a request for the unfiltered window list. Neither form permits input.
struct ForegroundQuery {
    let blocked: Set<String>
    let pid: Int?
    private let window: Int?

    private static func boolean(_ raw: Any?, _ expected: Bool) -> Bool {
        guard let value = raw as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID() else { return false }
        return value.boolValue == expected
    }

    private static func identity(_ input: [String: Any]) -> (Int, Int)? {
        guard let window = input["windowId"] as? NSNumber, CFGetTypeID(window) != CFBooleanGetTypeID(),
            let owner = input["ownerPid"] as? NSNumber, CFGetTypeID(owner) != CFBooleanGetTypeID(),
            let id = window as? UInt32, id > 0, let process = owner as? pid_t, process > 0
        else { return nil }
        return (Int(id), Int(process))
    }

    static func identifier(_ value: String) -> Bool {
        value.range(of: #"\A[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}\z"#, options: .regularExpression) != nil
    }

    init?(_ input: [String: Any]) {
        guard input["action"] as? String == "foreground", Self.boolean(input["foreground"], true),
            Set(input.keys).isSubset(of: ["action", "foreground", "blocked", "windowId", "ownerPid"]),
            let blocked = input["blocked"] as? [String], blocked.allSatisfy(Self.identifier)
        else { return nil }
        self.blocked = Set(blocked.map { $0.lowercased() })
        if input["windowId"] != nil || input["ownerPid"] != nil {
            guard let (id, process) = Self.identity(input) else { return nil }
            self.window = id
            self.pid = process
        } else {
            self.window = nil
            self.pid = nil
        }
    }

    static func isRead(_ input: [String: Any]) -> Bool {
        guard input["action"] as? String == "observe", boolean(input["foreground"], true), identity(input) != nil,
            let view = input["view"] as? String,
            ["status", "overview", "window", "changes", "region", "locate"].contains(view),
            let bundle = input["bundleId"] as? String, identifier(bundle),
            let path = input["path"] as? String, path.hasPrefix("/"),
            input["readFocus"] == nil || boolean(input["readFocus"], false)
        else { return false }
        return Set(input.keys).isSubset(of: [
            "action", "foreground", "view", "windowId", "ownerPid", "bundleId", "path",
            "sequence", "readFocus", "output", "maxEdge", "query", "region", "previous",
            "expectedBounds", "expectedGeometry", "liveWindow", "liveUntil", "waitMs",
        ])
    }

    func resolve(_ matches: [Int], pid: Int) -> Int? {
        // Check uniqueness before applying a requested ID. A pin must not
        // turn two indistinguishable focused-window candidates into a match.
        guard matches.count == 1, let id = matches.first, id > 0, UInt32(exactly: id) != nil,
            self.pid == nil || self.pid == pid, window == nil || window == id
        else { return nil }
        return id
    }

    static func result(screen: Bool, accessibility: Bool, target: [String: Any]? = nil) -> [String: Any] {
        let read: Set<String> = ["readSessionProtocol", "observationProtocol", "locateProtocol",
                                 "liveWindowProtocol", "changeWaitProtocol"]
        var result: [String: Any] = windowProtocols().filter { read.contains($0.key) }
        result["foregroundProtocol"] = 1
        result["screenPermission"] = screen
        result["inputPermission"] = accessibility
        result["targets"] = screen && accessibility ? target.map { [$0] } ?? [] : []
        return result
    }
}

struct ForegroundOwner: Equatable {
    let pid: Int
    let bundle: String
    let path: String
    let name: String

    func allowed(blocked: Set<String>, ownPid: Int) -> Bool {
        let id = bundle.lowercased()
        let protected: Set<String> = [
            "com.apple.loginwindow", "com.apple.systemuiserver", "com.apple.controlcenter",
            "com.apple.notificationcenterui", "com.apple.windowmanager", "com.apple.dock",
            "com.apple.systemsettings", "com.apple.keychainaccess", "com.apple.activitymonitor",
            "com.apple.terminal", "com.apple.security.authorizationhost", "com.openai.codex",
            "com.googlecode.iterm2", "dev.momo.minecraft.java",
        ]
        guard pid > 0, pid != ownPid, ForegroundQuery.identifier(bundle), path.hasPrefix("/"), !name.isEmpty,
            !blocked.contains(id), !permissionSurfaces.contains(id), !protected.contains(id)
        else { return false }
        let executable = URL(fileURLWithPath: path).lastPathComponent.lowercased()
        let label = name.lowercased()
        return !protectedInputs.contains { label.contains($0) || executable.contains($0) }
    }
}

struct ForegroundFocus: Equatable {
    let owner: ForegroundOwner
    let bounds: CGRect
    let title: String

    static func acceptableField(role: String?, subrole: String?) -> Bool {
        guard let role else { return false }
        return ![kAXMenuRole, kAXMenuItemRole, kAXSheetRole, kAXSecureTextFieldSubrole].contains(role)
            && subrole != kAXSecureTextFieldSubrole
    }

    func matches(pid: Int, bundle: String, layer: Int, visible: Bool, frame: CGRect,
                 title candidate: @autoclosure () -> String?) -> Bool {
        // Materialize a title only for the approved app and exact AX bounds.
        pid == owner.pid && bundle == owner.bundle && layer == 0 && visible && frame == bounds
            && matchesTitle(title, candidate() ?? "")
    }

    func target(id: Int) -> [String: Any] {
        ["windowId": id, "ownerPid": owner.pid, "name": owner.name, "bundleId": owner.bundle, "path": owner.path,
         "bounds": ["x": bounds.minX, "y": bounds.minY, "width": bounds.width, "height": bounds.height]]
    }
}

// MARK: - Window server

// NSWorkspace and AX must agree on the foreground process before any title
// lookup. Keep the focused AX object local to a single selection or read.
@MainActor
struct ForegroundWitness {
    private let element: AXUIElement
    let focus: ForegroundFocus

    static func current(pid: Int?, bundle: String? = nil, path: String? = nil,
                        blocked: Set<String> = []) -> ForegroundWitness {
        guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
        guard AXIsProcessTrusted() else { fail("INPUT_PERMISSION_REQUIRED") }
        guard let app = NSWorkspace.shared.frontmostApplication, app.activationPolicy == .regular,
            app.isActive, !app.isHidden, !app.isTerminated, pid == nil || pid == Int(app.processIdentifier),
            let actualBundle = app.bundleIdentifier, let actualPath = app.bundleURL?.resolvingSymlinksInPath().path,
            let name = app.localizedName
        else { fail("TARGET_NOT_FOREGROUND") }
        let owner = ForegroundOwner(pid: Int(app.processIdentifier), bundle: actualBundle, path: actualPath, name: name)
        guard owner.allowed(blocked: blocked, ownPid: Int(getpid())) else { fail("TARGET_DENIED") }
        guard bundle == nil || bundle == owner.bundle, path == nil || path == owner.path
        else { fail("APP_IDENTITY_CHANGED") }
        let system = AXUIElementCreateSystemWide()
        _ = AXUIElementSetMessagingTimeout(system, 0.075)
        var frontPid: pid_t = 0
        guard let front = axElement(axAttribute(system, kAXFocusedApplicationAttribute)),
            AXUIElementGetPid(front, &frontPid) == .success, frontPid == app.processIdentifier
        else { fail("TARGET_NOT_FOREGROUND") }
        _ = AXUIElementSetMessagingTimeout(front, 0.075)
        guard let focused = axElement(axAttribute(front, kAXFocusedWindowAttribute))
        else { fail("FOCUSED_WINDOW_UNAVAILABLE") }
        _ = AXUIElementSetMessagingTimeout(focused, 0.075)
        var windowPid: pid_t = 0
        guard AXUIElementGetPid(focused, &windowPid) == .success, windowPid == frontPid,
            axAttribute(focused, kAXRoleAttribute) as? String == kAXWindowRole,
            axAttribute(focused, kAXSubroleAttribute) as? String == kAXStandardWindowSubrole,
            axAttribute(focused, kAXModalAttribute) as? Bool != true,
            axAttribute(focused, kAXMinimizedAttribute) as? Bool != true,
            let bounds = axBounds(focused), bounds.width >= 2, bounds.height >= 2
        else { fail("FOCUSED_WINDOW_UNAVAILABLE") }
        if let field = axElement(axAttribute(front, kAXFocusedUIElementAttribute)) {
            _ = AXUIElementSetMessagingTimeout(field, 0.075)
            guard ForegroundFocus.acceptableField(role: axAttribute(field, kAXRoleAttribute) as? String,
                                                  subrole: axAttribute(field, kAXSubroleAttribute) as? String)
            else { fail("TARGET_DENIED") }
            if let parent = axElement(axAttribute(field, kAXWindowAttribute)), !CFEqual(parent, focused) {
                fail("TARGET_WINDOW_NOT_FOCUSED")
            }
        }
        guard let caption = title(focused) else { fail("FOCUSED_WINDOW_UNAVAILABLE") }
        return ForegroundWitness(element: focused, focus: ForegroundFocus(owner: owner, bounds: bounds, title: caption))
    }

    func verify(id: Int, bounds: CGRect) {
        let owner = focus.owner
        let now = Self.current(pid: owner.pid, bundle: owner.bundle, path: owner.path)
        guard CFEqual(element, now.element), focus == now.focus, focus.bounds == bounds,
            let row = selectedWindow(id, owner.pid), rect(row) == bounds,
            matchesTitle(focus.title, row[kCGWindowName as String] as? String ?? "")
        else { fail("TARGET_WINDOW_NOT_FOCUSED") }
        let key = WindowSourceKey(window: id, pid: owner.pid, bundle: owner.bundle, geometry: geometryKey(bounds))
        guard ForegroundWindow(key: key, bounds: bounds, path: owner.path).visible()
        else { fail("TARGET_NOT_FOREGROUND") }
    }
}

@MainActor
func foregroundSelection(_ query: ForegroundQuery) async throws -> [String: Any] {
    let screen = CGPreflightScreenCaptureAccess(), ax = AXIsProcessTrusted()
    guard screen && ax else { return ForegroundQuery.result(screen: screen, accessibility: ax) }
    let witness = ForegroundWitness.current(pid: query.pid, blocked: query.blocked)
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    let matches = content.windows.compactMap { window -> Int? in
        guard let owner = window.owningApplication,
            witness.focus.matches(pid: Int(owner.processID), bundle: owner.bundleIdentifier,
                                  layer: window.windowLayer, visible: window.isOnScreen,
                                  frame: window.frame, title: window.title)
        else { return nil }
        return Int(window.windowID)
    }
    guard let id = query.resolve(matches, pid: witness.focus.owner.pid)
    else { fail(matches.count > 1 ? "AMBIGUOUS_FOCUSED_WINDOW" : "TARGET_WINDOW_NOT_FOCUSED") }
    witness.verify(id: id, bounds: witness.focus.bounds)
    return ForegroundQuery.result(screen: true, accessibility: true, target: witness.focus.target(id: id))
}
