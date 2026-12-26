// Local test application only. The test runner checks this PID, the window ID and
// the observed effects independently of what the model or the native helper says.
import AppKit
import Foundation

final class Counter: NSObject {
    var flips = 0
    var presses = 0
    @objc func flip() { flips += 1 }
    @objc func press() { presses += 1 }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let previous = NSWorkspace.shared.frontmostApplication
let counter = Counter()
let panel = NSWindow(
    contentRect: NSRect(x: 0, y: 0, width: 430, height: 248),
    styleMask: [.titled], backing: .buffered, defer: false)
panel.isReleasedWhenClosed = false
panel.title = "momo · Local input check"
panel.center()
let header = NSTextField(labelWithString: "momo  /  临时测试窗口")
header.frame = NSRect(x: 23, y: 196, width: 360, height: 28)
let box = NSButton(checkboxWithTitle: "显示网格", target: counter, action: #selector(Counter.flip))
box.identifier = NSUserInterfaceItemIdentifier("grid")
box.frame = NSRect(x: 24, y: 150, width: 132, height: 26)
let field = NSTextField(frame: NSRect(x: 24, y: 98, width: 380, height: 30))
field.identifier = NSUserInterfaceItemIdentifier("caption")
field.placeholderString = "输入验证"
let button = NSButton(title: "应用", target: counter, action: #selector(Counter.press))
button.frame = NSRect(x: 20, y: 34, width: 112, height: 32)
for view: NSView in [header, box, field, button] { panel.contentView!.addSubview(view) }
panel.makeKeyAndOrderFront(nil)
app.activate(ignoringOtherApps: true)
// The insertion point otherwise blinks between two observations of a still window.
panel.makeFirstResponder(panel.contentView)

func report() {
    let status: [String: Any] = [
        "pid": getpid(), "windowId": panel.windowNumber,
        "active": app.isActive && panel.isKeyWindow && panel.isVisible &&
            NSWorkspace.shared.frontmostApplication?.processIdentifier == getpid(),
        "checked": box.state == .on, "flips": counter.flips, "presses": counter.presses,
        "exact": field.stringValue == "momo 你好、こんにちは 👋🏽 Bonjour！",
        "length": field.stringValue.utf16.count,
        "partial": !field.stringValue.isEmpty && field.stringValue.allSatisfy { $0 == "x" },
    ]
    let data = try! JSONSerialization.data(withJSONObject: status)
    FileHandle.standardOutput.write(data + Data([10]))
}

func finish() -> Never {
    let active = app.isActive
    panel.orderOut(nil)
    if active, let previous, !previous.isTerminated { previous.activate(options: []) }
    exit(0)
}

Timer.scheduledTimer(withTimeInterval: 100, repeats: false) { _ in finish() }
DispatchQueue.global().async {
    while let command = readLine() {
        DispatchQueue.main.sync {
            switch command {
            case "close": finish()
            case "field": panel.makeFirstResponder(field)
            case "mark":
                header.stringValue = "momo  /  窗口已更新"
                panel.displayIfNeeded()
            default: break
            }
            report()
        }
    }
    DispatchQueue.main.async { finish() }
}
app.run()
