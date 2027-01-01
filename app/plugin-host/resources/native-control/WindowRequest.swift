import AppKit
import CoreGraphics
import Foundation
import ScreenCaptureKit

let permissionSurfaces: Set<String> = [
    "dev.momo.electron", "com.apple.systempreferences", "com.apple.securityagent",
]
// Preserve the no-shell and privileged-prompt boundaries for input.
let protectedInputs = [
    "terminal", "iterm", "warp", "1password", "keychain", "system settings", "activity monitor", "codex",
    "deepseek harness",
]

// Per-request state only. A warm process may serve repeated reads, never a
// stored permission, observation, action, image or accessibility reference.
struct WindowRequest {
    let input: [String: Any]
    let action: String
    let foreground: Bool
    let gamePurpose: Bool
    let id: Int
    let pid: Int
    let locating: Bool
    let readingControl: Bool
    let writingControl: Bool
    let searching: Bool
    let query: String?

    init(_ input: [String: Any]) {
        self.input = input
        guard let action = input["action"] as? String else { fail("INVALID_INPUT") }
        self.action = action
        foreground = input["foreground"] != nil
        if foreground && !ForegroundQuery.isRead(input) { fail("ACTION_DENIED") }
        gamePurpose = input["purpose"] as? String == "minecraft"
        self.id = input["windowId"] as? Int ?? 0
        self.pid = input["ownerPid"] as? Int ?? 0
        guard id > 0, pid > 0, pid_t(exactly: pid) != nil, UInt32(exactly: id) != nil else {
            fail("INVALID_TARGET")
        }
        self.locating = action == "observe" && input["view"] as? String == "locate"
        self.readingControl = action == "observe" && input["view"] as? String == "control"
        self.writingControl = action == "press" || action == "set_checked" || action == "point"
        self.searching = locating || readingControl || writingControl
        self.query = searching ? locateQuery(input["query"]) : nil
        if searching && query == nil { fail("ACTION_DENIED") }
    }

    func focusedWindow(_ w: [String: Any], _ r: CGRect, timeout: Float = 0.045) -> (AXUIElement?, String) {
        let app = AXUIElementCreateApplication(pid_t(pid))
        var focused: CFTypeRef?
        _ = AXUIElementSetMessagingTimeout(app, timeout)
        guard AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &focused) == .success,
            let focused
        else { return (nil, "FOCUSED_WINDOW_UNAVAILABLE") }
        guard CFGetTypeID(focused) == AXUIElementGetTypeID() else { return (nil, "FOCUSED_WINDOW_UNAVAILABLE") }
        let window = focused as! AXUIElement
        var position: CFTypeRef?
        var size: CFTypeRef?
        _ = AXUIElementSetMessagingTimeout(window, timeout)
        guard AXUIElementCopyAttributeValue(window, kAXPositionAttribute as CFString, &position) == .success,
            AXUIElementCopyAttributeValue(window, kAXSizeAttribute as CFString, &size) == .success, let position,
            let size
        else { return (nil, "FOCUSED_WINDOW_UNAVAILABLE") }
        var point = CGPoint.zero
        var dimensions = CGSize.zero
        guard CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID(),
            AXValueGetValue(position as! AXValue, .cgPoint, &point),
            AXValueGetValue(size as! AXValue, .cgSize, &dimensions), CGRect(origin: point, size: dimensions) == r
        else { return (nil, "TARGET_WINDOW_NOT_FOCUSED") }
        // Normal browser windows often share bounds. Cross-check the focused AX
        // title with the selected CG window, retaining fail-closed ambiguity checks.
        let selectedTitle = w[kCGWindowName as String] as? String ?? ""
        let axTitle = title(window)
        guard matchesTitle(axTitle, selectedTitle), !gamePurpose || axTitle == selectedTitle else {
            return (nil, "TARGET_WINDOW_NOT_FOCUSED")
        }
        let matches = windows().filter {
            ($0[kCGWindowOwnerPID as String] as? Int) == pid && ($0[kCGWindowLayer as String] as? Int) == 0
                && rect($0) == r && matchesTitle(axTitle, $0[kCGWindowName as String] as? String ?? "")
        }
        guard matches.count == 1 && (matches[0][kCGWindowNumber as String] as? Int) == id else {
            return (nil, "AMBIGUOUS_FOCUSED_WINDOW")
        }
        return (window, "")
    }
    private func focusState(_ bounds: CGRect) -> [String: Any] {
        guard input["readFocus"] as? Bool == true, AXIsProcessTrusted(),
            let selected = selectedWindow(id, pid),
            let bundle = NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier?.lowercased(),
            !permissionSurfaces.contains(bundle),
            let name = (selected[kCGWindowOwnerName as String] as? String)?.lowercased(),
            !protectedInputs.contains(where: { name.contains($0) })
        else { return [:] }
        guard let window = focusedWindow(selected, bounds).0 else { return [:] }
        let app = AXUIElementCreateApplication(pid_t(pid))
        _ = AXUIElementSetMessagingTimeout(app, 0.15)
        var state: [String: Any] = ["windowFocused": true]
        func attribute(_ item: AXUIElement, _ key: String) -> CFTypeRef? {
            var value: CFTypeRef?
            guard AXUIElementCopyAttributeValue(item, key as CFString, &value) == .success else { return nil }
            return value
        }
        // No subtree walk, labels, document contents, editable values or password fields.
        guard let item = attribute(app, kAXFocusedUIElementAttribute), CFGetTypeID(item) == AXUIElementGetTypeID()
        else { return state }
        let element = item as! AXUIElement
        _ = AXUIElementSetMessagingTimeout(element, 0.15)
        var owner: pid_t = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid_t(pid),
            let parent = attribute(element, kAXWindowAttribute), CFEqual(parent, window),
            let role = attribute(element, kAXRoleAttribute) as? String,
            [kAXButtonRole, kAXCheckBoxRole, kAXRadioButtonRole, kAXPopUpButtonRole, kAXSliderRole].contains(role)
        else { return state }
        var focus: [String: Any] = ["role": role]
        if let enabled = attribute(element, kAXEnabledAttribute) as? Bool { focus["enabled"] = enabled }
        if [kAXCheckBoxRole, kAXRadioButtonRole].contains(role),
            let value = attribute(element, kAXValueAttribute) as? Int, value == 0 || value == 1
        {
            focus["checked"] = value == 1
        }
        guard let now = attribute(app, kAXFocusedUIElementAttribute), CFEqual(now, element),
            let current = focusedWindow(selected, bounds).0, CFEqual(current, window),
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(pid)
        else { return [:] }
        state["focus"] = focus
        return state
    }
    func target(_ requireFront: Bool) -> CGRect {
        guard let w = selectedWindow(id, pid) else { fail("TARGET_GONE") }
        if gamePurpose {
            guard let identity = gameBinding(w), input["bundleId"] as? String == identity.bundle,
                input["path"] as? String == identity.path, input["gameInstance"] as? String == identity.instance
            else { fail("APP_IDENTITY_CHANGED") }
        } else if let bundle = input["bundleId"] as? String, let path = input["path"] as? String {
            guard let app = NSRunningApplication(processIdentifier: pid_t(pid)), app.bundleIdentifier == bundle,
                app.bundleURL?.resolvingSymlinksInPath().path == path
            else { fail("APP_IDENTITY_CHANGED") }
        }
        let bundle = NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier?.lowercased() ?? ""
        let name = (w[kCGWindowOwnerName as String] as? String ?? "").lowercased()
        if (action != "observe" || searching || foreground)
            && (permissionSurfaces.contains(bundle) || protectedInputs.contains(where: { name.contains($0) }))
        {
            fail("TARGET_DENIED")
        }
        if requireFront && (NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0) != pid_t(pid) {
            fail("TARGET_NOT_FOREGROUND")
        }
        let r = rect(w)
        if r.width < 2 || r.height < 2 { fail("TARGET_HIDDEN") }
        if input["expectedBounds"] != nil {
            guard let b = input["expectedBounds"] as? [String: Double],
                b["x"] == r.minX, b["y"] == r.minY, b["width"] == r.width, b["height"] == r.height
            else { fail("TARGET_MOVED") }
        }
        if !gamePurpose, let previous = input["expectedGeometry"] as? String, geometryKey(r) != previous {
            fail("TARGET_MOVED")
        }
        if requireFront {
            let (window, reason) = focusedWindow(w, r)
            if window == nil { fail(reason) }
        }
        return r
    }
    func desktopProof(_ initial: CGRect, in verifiedWindow: AXUIElement? = nil) -> DesktopProof? {
        guard !gamePurpose, AXIsProcessTrusted(), let row = selectedWindow(id, pid),
            let app = NSRunningApplication(processIdentifier: pid_t(pid)), let bundle = app.bundleIdentifier,
            let name = row[kCGWindowOwnerName as String] as? String,
            !permissionSurfaces.contains(bundle.lowercased()),
            !protectedInputs.contains(where: { name.lowercased().contains($0) })
        else { return nil }
        let sample = InputSample.current()
        let visibleTitle = row[kCGWindowName as String] as? String ?? ""
        let context = ControlState.identity([
            String(id), String(pid), bundle, visibleTitle, app.isActive ? "front" : "background",
        ])
        let needsField = verifiedWindow != nil || action == "observe" && !readingControl
        let focus =
            app.isActive && needsField
            ? (verifiedWindow ?? focusedWindow(row, initial, timeout: 0.15).0)
                .flatMap { DesktopProof.keyboardTarget(pid_t(pid), window: $0) } : nil
        return DesktopProof(activity: sample, context: context, focus: focus)
    }

    func namedControls(_ initial: CGRect) -> WindowControls {
        guard !gamePurpose, let query, input["path"] is String, input["bundleId"] is String else {
            fail("ACTION_DENIED")
        }
        guard AXIsProcessTrusted() else { fail("INPUT_PERMISSION_REQUIRED") }
        guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
        guard target(false) == initial, let row = selectedWindow(id, pid), rect(row) == initial,
            NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(pid),
            let focused = focusedWindow(row, initial, timeout: 0.15).0
        else { fail("TARGET_WINDOW_NOT_FOCUSED") }
        return WindowControls(window: focused, pid: pid_t(pid), bounds: initial, query: query)
    }

    @MainActor
    func observe(_ initial: CGRect, session: WindowReadSession<WindowChangeFeed>? = nil) async throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
        guard action == "observe" else { fail("ACTION_DENIED") }
        let view = input["view"] as? String ?? "window"
        let lease = WindowLease(input)
        if input["liveWindow"] != nil || input["liveUntil"] != nil || input["waitMs"] != nil {
            guard #available(macOS 14.2, *), session != nil, lease != nil else { fail("ACTION_DENIED") }
        } else {
            session?.stop()
        }
        if readingControl || view == "status" { session?.sources.invalidate() }
        let focus = foreground ? ForegroundWitness.current(
            pid: pid, bundle: input["bundleId"] as? String, path: input["path"] as? String) : nil
        let geometry = geometryKey(initial)
        let start = DispatchTime.now().uptimeNanoseconds
        let activity = gamePurpose ? gameActivity(initial, pid_t(pid)) : nil
        let beforeInput = input["guardInput"] as? Bool == true ? desktopProof(initial) : nil
        let readBoundary = mach_absolute_time()
        let initialGameTitle = gamePurpose ? selectedWindow(id, pid)?[kCGWindowName as String] as? String : nil
        var hud = false
        var result: [String: Any] = [
            "bounds": ["x": initial.minX, "y": initial.minY, "width": initial.width, "height": initial.height],
            "geometry": geometry,
        ]
        func finishObservation() -> [String: Any] {
            focus?.verify(id: id, bounds: initial)
            guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
            guard target(false) == initial, geometryKey(initial) == geometry else { fail("TARGET_MOVED") }
            if let before = activity {
                guard let instance = input["gameInstance"] as? String,
                    let title = selectedWindow(id, pid)?[kCGWindowName as String] as? String,
                    title == initialGameTitle
                else { fail("TARGET_GONE") }
                let after = gameActivity(initial, pid_t(pid))
                let idle = before.idle && after.idle && before.counters == after.counters
                let centered = before.centered && after.centered
                result["appFrontmost"] = before.active && after.active
                result["gameCursorCentered"] = centered
                result["gameInputIdle"] = idle
                result["gameHudVisible"] = hud
                result["geometry"] = gameStamp(
                    start, geometry, instance, title, after.counters,
                    before.active && after.active && centered && idle && hud)
            }
            if let beforeInput {
                // Only a requested status can lend a text selection. The
                // range, length and control identity stay in this process.
                var editorStamp: String?
                var field: String?
                if view == "status", !gamePurpose, !foreground, input["readSelection"] as? Bool == true,
                   result["windowFocused"] as? Bool == true, let focus = beforeInput.focus,
                   let row = selectedWindow(id,pid), let window = focusedWindow(row,initial).0,
                   let editor = FocusedEditor(pid:pid_t(pid),window:window,focus:focus),
                   let state = editor.read(captureField:{ field=$0 }) {
                    guard CGPreflightScreenCaptureAccess(), AXIsProcessTrusted(), target(true) == initial,
                          geometryKey(initial) == geometry else { fail("FOCUS_CHANGED") }
                    editorStamp = state.stamp(focus)
                }
                var proof = beforeInput.evidence(until: InputSample.current())
                if proof["ready"] as? Bool == true, let editorStamp {
                    proof["editor"] = editorStamp
                    if let field { proof["field"] = field }
                }
                result["inputProof"] = proof
            }
            return result
        }
        if readingControl {
            let controls = namedControls(initial)
            let match = controls.resolve(available: {
                NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(pid)
            })
            guard CFEqual(controls.window, namedControls(initial).window) else {
                fail("TARGET_WINDOW_NOT_FOCUSED")
            }
            result["view"] = view
            result.merge(match.evidence) { _, new in new }
            return finishObservation()
        }
        if view == "status" {
            focus?.verify(id: id, bounds: initial)
            let front = NSRunningApplication(processIdentifier: pid_t(pid))?.isActive == true
            result["view"] = view
            result["appFrontmost"] = front
            if !gamePurpose && input["readFocus"] as? Bool == true {
                if !AXIsProcessTrusted() {
                    result["focusStatus"] = "unavailable"
                } else if !front {
                    result["focusStatus"] = "background"
                } else {
                    result.merge(focusState(initial)) { _, new in new }
                    result["focusStatus"] = result["focus"] == nil ? "unverified" : "observed"
                }
            }
            return finishObservation()
        }
        guard ["window", "overview", "changes", "region", "locate"].contains(view) else { fail("ACTION_DENIED") }
        let previous = input["previous"] as? [String: Any]
        if view == "region", previous?["geometry"] as? String != geometry { fail("STALE_OBSERVATION") }
        // Capture only this window. Never fall back to the display.
        guard let path = input["output"] as? String else { fail("OUTPUT_REQUIRED") }
        if #available(macOS 14.2, *), !gamePurpose, let bundle = input["bundleId"] as? String {
            let subject = WindowSourceKey(window: id, pid: pid, bundle: bundle, geometry: geometry)
            let front = ForegroundWindow(key: subject, bounds: initial, path: input["path"] as? String)
            let key = session != nil && front.visible() ? subject : nil
            if lease != nil && key == nil { fail("TARGET_NOT_FOREGROUND") }
            let source = try await (session?.sources ?? WindowSourceCache()).source(for: key, at: start) {
                try await WindowCapture.open(id: id, pid: pid_t(pid), bundle: bundle, bounds: initial)
            }
            var live: WindowChangeFeed?
            var changes: WindowChangeFeed?
            var sample: WindowSample?
            defer {
                changes?.stop()
                live?.frames.pause()
            }
            let began = DispatchTime.now()
            var wait = ChangeWait(started: began.uptimeNanoseconds, lease: lease)
            func checkForeground() {
                guard lease?.isActive() != false, live?.frames.active != false, changes?.frames.active != false
                else { fail("REVOKED") }
                guard front.visible() else { fail("TARGET_NOT_FOREGROUND") }
                if input["guardInput"] as? Bool == true {
                    guard let beforeInput, AXIsProcessTrusted(), beforeInput.activity.permits(InputSample.current())
                    else { fail("USER_TAKEOVER") }
                }
            }
            if let lease, let session, let key {
                focus?.verify(id: id, bounds: initial)
                if input["guardInput"] as? Bool == true && beforeInput == nil { fail("ACTION_DENIED") }
                live = try session.follow(key, lease: lease, approved: { [activity = beforeInput?.activity, foreground] in
                    CGPreflightScreenCaptureAccess() && (!foreground || AXIsProcessTrusted()) && front.visible() &&
                        (activity.map { AXIsProcessTrusted() && $0.permits(InputSample.current()) } ?? true)
                }) {
                    WindowChangeFeed.start(source, until: lease.deadline, live: true)
                }
                // A delayed idle/old frame never satisfies a new action.
                // A quiet window still gets a new, independent one-shot.
                sample = try await live?.frames.next(after: readBoundary, timeout: 16_000_000)
            }
            while true {
                guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
                guard target(false) == initial, geometryKey(initial) == geometry else { fail("TARGET_MOVED") }
                if lease != nil || changes != nil { checkForeground() }
                focus?.verify(id: id, bounds: initial)
                let boundary = mach_absolute_time()
                let image = try await source.image(sample)
                sample = nil
                let (metadata, frame) = windowEvidence(
                    image, view: view, geometry: geometry, previous: previous,
                    region: input["region"] as? [String: Int], windowLimit: input["maxEdge"] as? Int ?? 1536,
                    query: query, guardPointer: beforeInput != nil)
                if lease != nil || changes != nil { checkForeground() }
                if view == "changes", input["waitForChange"] as? Bool == true || lease?.waitMs != nil,
                    wait.retry(
                        unchanged: metadata["changed"] as? Bool == false, now: DispatchTime.now().uptimeNanoseconds
                    )
                {
                    if let beforeInput, !beforeInput.activity.permits(InputSample.current()) {
                        fail("USER_TAKEOVER")
                    }
                    if lease == nil, key != nil, beforeInput != nil, wait.attempts == 1 {
                        guard CGPreflightScreenCaptureAccess() else { fail("SCREEN_PERMISSION_REQUIRED") }
                        guard target(false) == initial, geometryKey(initial) == geometry else { fail("TARGET_MOVED") }
                        checkForeground()
                        changes = WindowChangeFeed.start(source, until: began + .milliseconds(280))
                    }
                    let delay = wait.delay(at: DispatchTime.now().uptimeNanoseconds)
                    if let feed = live ?? changes {
                        sample = try await feed.frames.next(after: boundary, timeout: delay)
                    } else {
                        try await Task.sleep(nanoseconds: delay)
                    }
                    continue
                }
                if let frame {
                    guard let bytes = NSBitmapImageRep(cgImage: frame).representation(using: .png, properties: [:])
                    else { fail("CAPTURE_FAILED") }
                    try bytes.write(to: URL(fileURLWithPath: path), options: .atomic)
                }
                result.merge(metadata) { _, new in new }
                if lease != nil || changes != nil { checkForeground() }
                return finishObservation()
            }
        }
        focus?.verify(id: id, bounds: initial)
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
        p.arguments = windowCaptureArguments(id, path)
        try p.run()
        p.waitUntilExit()
        if p.terminationStatus != 0 { fail("CAPTURE_FAILED") }
        guard target(false) == initial, geometryKey(initial) == geometry else { fail("TARGET_MOVED") }
        let url = URL(fileURLWithPath: path)
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
            let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
        else { fail("CAPTURE_FAILED") }
        if gamePurpose { hud = gameCrosshair(image, bounds: initial) }
        let (metadata, frame) = windowEvidence(
            image, view: view, geometry: geometry, previous: previous,
            region: input["region"] as? [String: Int], windowLimit: input["maxEdge"] as? Int ?? 1536,
            query: query, guardPointer: beforeInput != nil)
        result.merge(metadata) { _, new in new }
        if locating && frame == nil {
            // A non-unique result may never leave a usable screenshot for the host.
            do { try FileManager.default.removeItem(at: url) } catch { fail("CAPTURE_FAILED") }
        }
        if let frame, locating || frame.width != image.width || frame.height != image.height {
            guard let bytes = NSBitmapImageRep(cgImage: frame).representation(using: .png, properties: [:]) else {
                fail("CAPTURE_FAILED")
            }
            try bytes.write(to: url, options: .atomic)
        }
        return finishObservation()
    }
}

// Keep only structural identity for the brief guard between reads. Never
// capture a request (including output paths, old hashes or query strings)
// in the background task. The pet floats above normal layer-zero windows.
struct ForegroundWindow {
    let key: WindowSourceKey
    let bounds: CGRect
    let path: String?

    @MainActor
    func visible() -> Bool {
        guard let path, NSWorkspace.shared.frontmostApplication?.processIdentifier == pid_t(key.pid),
            let app = NSRunningApplication(processIdentifier: pid_t(key.pid)),
            app.bundleIdentifier == key.bundle, app.bundleURL?.resolvingSymlinksInPath().path == path,
            !permissionSurfaces.contains(key.bundle.lowercased()),
            let window = selectedWindow(key.window, key.pid), rect(window) == bounds,
            liveGeometry(bounds) == key.geometry, (window[kCGWindowAlpha as String] as? CGFloat ?? 0) > 0,
            let name = window[kCGWindowOwnerName as String] as? String,
            !protectedInputs.contains(where: { name.lowercased().contains($0) }),
            let above = CGWindowListCopyWindowInfo(
                [.optionOnScreenAboveWindow, .excludeDesktopElements], CGWindowID(key.window)) as? [[String: Any]]
        else { return false }
        return key.uncovered(bounds, above: above)
    }
}

// One request at a time. The host closes the pipe on revocation or idle.
// Reading on a background queue leaves AppKit free to receive focus updates.
private func readFrame() async -> Data? {
    await withCheckedContinuation { resume in
        DispatchQueue.global(qos: .userInitiated).async {
            var data = Data()
            var buffer = [UInt8](repeating: 0, count: 8192)
            // The host closes an idle reader after 10 s (15 s with live
            // input proofs). Only time out an orphaned pipe after that.
            while gamePipeReady(STDIN_FILENO, 20_000) == 1 {
                let count = Darwin.read(STDIN_FILENO, &buffer, buffer.count)
                guard count > 0, data.count + count <= 1_048_576 else { break }
                data.append(contentsOf: buffer.prefix(count))
                if buffer.prefix(count).contains(10) {
                    // Never execute a queued second command from the same frame.
                    guard data.firstIndex(of: 10) == data.count - 1 else { break }
                    resume.resume(returning: data)
                    return
                }
            }
            resume.resume(returning: nil)
        }
    }
}

private struct ReadScope: Equatable {
    let window: Int
    let pid: Int
    let bundle: String
    let path: String
    let interaction: Bool
    let foreground: Bool

    init(_ request: WindowRequest) {
        let input = request.input
        guard request.action == "observe", input["purpose"] == nil, input["inputLease"] == nil,
            let bundle = input["bundleId"] as? String, !bundle.isEmpty,
            let path = input["path"] as? String, path.hasPrefix("/")
        else { fail("ACTION_DENIED") }
        interaction = input["guardInput"] as? Bool == true
        foreground = request.foreground
        if !interaction && (request.readingControl || input["readFocus"] as? Bool == true) {
            fail("ACTION_DENIED")
        }
        self.window = request.id
        self.pid = request.pid
        self.bundle = bundle
        self.path = path
    }
}

@MainActor
func serveWindowReads() async -> Never {
    var scope: ReadScope?
    // A system stop can also arrive while an independent input helper is
    // preparing a gesture. Closing this channel withdraws its input lease.
    let session = WindowReadSession<WindowChangeFeed> { fail("REVOKED") }
    var lastWasLive = false
    var sequence = 0
    while let data = await readFrame() {
        sequence += 1
        guard let input = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            input["sequence"] as? Int == sequence
        else { fail("INVALID_INPUT") }
        do {
            let frame: [String: Any]
            if input["action"] as? String == "confirm_live" {
                guard lastWasLive, scope != nil, Set(input.keys) == ["sequence", "action"]
                else { fail("ACTION_DENIED") }
                try session.confirm()
                frame = ["current": true]
            } else {
                let request = WindowRequest(input)
                let current = ReadScope(request)
                guard scope == nil || scope == current else { fail("ACTION_DENIED") }
                scope = current
                frame = try await request.observe(request.target(false), session: session)
                lastWasLive = input["liveWindow"] as? Bool == true
            }
            let payload = try JSONSerialization.data(withJSONObject: ["sequence": sequence, "frame": frame])
            try FileHandle.standardOutput.write(contentsOf: payload + Data([10]))
        } catch let error as WindowReadError {
            fail(error.rawValue)
        } catch is CancellationError {
            fail("REVOKED")
        } catch {
            fail("CAPTURE_FAILED")
        }
    }
    session.stop()
    exit(0)
}
