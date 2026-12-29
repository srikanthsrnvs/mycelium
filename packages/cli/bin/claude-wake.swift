import Cocoa
import ApplicationServices

// One fixed action in the already open, explicitly authorized conversation.
// Never navigate, focus another app, paste, or synthesize keyboard input.
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

func children(_ element: AXUIElement) -> [AXUIElement] {
    attribute(element, "AXChildren") as? [AXUIElement] ?? []
}

func find(_ root: AXUIElement, role: String, label: String? = nil) -> [AXUIElement] {
    var stack = [root]
    var results = [AXUIElement]()
    var remaining = 8000
    while let current = stack.popLast() {
        remaining -= 1
        guard remaining > 0 else { return [] }
        if attribute(current, "AXRole") as? String == role {
            if label == nil || attribute(current, "AXDescription") as? String == label {
                results.append(current)
            }
        } else {
            stack.append(contentsOf: children(current))
        }
    }
    return results
}

func only(_ elements: [AXUIElement]) -> AXUIElement? {
    elements.count == 1 ? elements.first : nil
}

guard CommandLine.arguments.count == 2, let id = UUID(uuidString: CommandLine.arguments[1]),
      AXIsProcessTrusted() else { print("unavailable"); exit(1) }
let apps = NSRunningApplication.runningApplications(withBundleIdentifier: "com.anthropic.claudefordesktop")
guard apps.count == 1, let app = apps.first else { print("closed"); exit(2) }
let root = AXUIElementCreateApplication(app.processIdentifier)
AXUIElementSetMessagingTimeout(root, 1)
_ = AXUIElementSetAttributeValue(root, "AXManualAccessibility" as CFString, kCFBooleanTrue)

func target() -> AXUIElement? {
    let windows = (attribute(root, "AXWindows") as? [AXUIElement] ?? []).filter {
        attribute($0, "AXMinimized") as? Bool != true
    }
    return only(windows.flatMap { find($0, role: "AXWebArea") }.filter {
        guard let url = attribute($0, "AXURL") as? URL else { return false }
        return url.scheme == "https" && url.host == "claude.ai" && url.path == "/chat/" + id.uuidString.lowercased()
    })
}

let prompt = "Check Mycelium"
guard let page = target() else { print("different-chat"); exit(2) }
// Electron can reuse an editor during navigation. Require a stable window
// and page before even writing the fixed phrase.
Thread.sleep(forTimeInterval: 0.75)
guard let stable = target(), CFEqual(stable, page) else { print("busy"); exit(2) }
guard let editor = only(find(page, role: "AXTextArea", label: "Write your prompt to Claude")),
      let value = attribute(editor, "AXValue") as? String else { print("no-composer"); exit(2) }
guard value.isEmpty || value == "\n" else { print("draft"); exit(2) }
guard find(page, role: "AXButton", label: "Stop response").isEmpty,
      let confirmed = target(), CFEqual(page, confirmed),
      attribute(editor, "AXValue") as? String == value else { print("busy"); exit(2) }

// From here on a failure may have left a draft. The caller must not retry.
guard AXUIElementSetAttributeValue(editor, "AXValue" as CFString, prompt as CFString) == .success
    else { print("unsupported"); exit(1) }
for _ in 0..<8 {
    Thread.sleep(forTimeInterval: 0.1)
    guard let current = target(), CFEqual(page, current),
          let draft = attribute(editor, "AXValue") as? String, draft == prompt || draft == prompt + "\n"
        else { print("changed"); exit(1) }
    if let button = only(find(current, role: "AXButton", label: "Send message")),
       attribute(button, "AXEnabled") as? Bool == true {
        guard let last = target(), CFEqual(last, page),
              let sameEditor = only(find(last, role: "AXTextArea", label: "Write your prompt to Claude")),
              CFEqual(sameEditor, editor), attribute(editor, "AXValue") as? String == draft,
              AXUIElementPerformAction(button, kAXPressAction as CFString) == .success
            else { print("unconfirmed"); exit(1) }
        print("submitted")
        exit(0)
    }
}
print("no-send")
exit(1)
