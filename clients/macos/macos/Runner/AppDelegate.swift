import Cocoa
import FlutterMacOS

@main
class AppDelegate: FlutterAppDelegate {
  private var statusItem: NSStatusItem?
  private let popover = NSPopover()
  private var channel: FlutterMethodChannel?
  private var devices: [[String: Any]] = []
  private var connected = false
  private var enabled = false

  override func applicationDidFinishLaunching(_ notification: Notification) {
    // FlutterAppDelegate does not implement this optional NSApplicationDelegate callback.
    NSApp.setActivationPolicy(.accessory)
    guard let window = mainFlutterWindow,
          let controller = window.contentViewController as? FlutterViewController else { return }
    window.orderOut(nil)
    window.contentViewController = nil
    controller.view.frame = NSRect(x: 0, y: 0, width: 370, height: 560)
    popover.contentSize = NSSize(width: 370, height: 560)
    popover.behavior = .transient
    popover.animates = true
    popover.contentViewController = controller
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    statusItem = item
    item.button?.target = self
    item.button?.action = #selector(togglePopover(_:))
    item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
    updateIcon()
    let bridge = FlutterMethodChannel(name: "codas/mac/menu", binaryMessenger: controller.engine.binaryMessenger)
    channel = bridge
    bridge.setMethodCallHandler { [weak self] call, result in
      guard let self else { result(FlutterMethodNotImplemented); return }
      switch call.method {
      case "state":
        if let state = call.arguments as? [String: Any] {
          self.enabled = state["enabled"] as? Bool ?? false
          self.connected = state["connected"] as? Bool ?? false
        }
        self.updateIcon()
        result(nil)
      case "devices":
        self.devices = call.arguments as? [[String: Any]] ?? []
        self.updateIcon()
        result(nil)
      case "exitApproved":
        result(nil)
        NSApp.terminate(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
    NSLog("CODAS_MENU_READY")
    if CommandLine.arguments.contains("--codas-menu-smoke") {
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        self.togglePopover(nil)
        if self.popover.isShown {
          NSLog("CODAS_MENU_POPOVER_SHOWN")
          self.popover.performClose(nil)
          NSApp.terminate(nil)
        }
      }
    }
  }

  // Finder/Spotlight activation must also provide a visible entry point.
  override func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !popover.isShown { togglePopover(nil) }
    return false
  }

  private func updateIcon() {
    guard let button = statusItem?.button else { return }
    let rows = Array(devices.prefix(5))
    let base = NSImage(named: "CodasMenuIcon")
    let width: CGFloat = rows.isEmpty ? 24 : 33
    let image = NSImage(size: NSSize(width: width, height: 22), flipped: false) { _ in
      if let base {
        base.draw(in: NSRect(x: 1, y: 1, width: 20, height: 20),
                  from: .zero, operation: .sourceOver, fraction: 1)
      } else {
        NSColor.labelColor.setFill()
        for point in [NSPoint(x: 11,y: 17), NSPoint(x: 5,y: 5), NSPoint(x: 17,y: 5)] {
          NSBezierPath(ovalIn: NSRect(x: point.x-2,y: point.y-2,width: 4,height: 4)).fill()
        }
      }
      let height = CGFloat(rows.count) * 4 - 1
      for (i, row) in rows.enumerated() {
        let online = row["presence"] as? String == "online"
        (online ? NSColor.systemGreen : NSColor.systemGray).setFill()
        NSBezierPath(ovalIn: NSRect(x: 26,y: (22-height)/2+CGFloat(rows.count-1-i)*4,width: 3,height: 3)).fill()
      }
      return true
    }
    image.isTemplate = rows.isEmpty
    button.image = image
    button.imagePosition = .imageOnly
    let title = !enabled ? "访问关闭" : connected ? "已连接" : "正在连接"
    let details = rows.map { "\($0["name"] as? String ?? "Device"): \($0["presence"] as? String ?? "unknown")" }
    button.toolTip = (["Codas · " + title] + details).joined(separator: "\n")
    button.setAccessibilityLabel("Codas · " + title)
  }

  @objc private func togglePopover(_ sender: Any?) {
    if popover.isShown { popover.performClose(sender); return }
    guard let button = statusItem?.button else { return }
    NSApp.activate(ignoringOtherApps: true)
    popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
    popover.contentViewController?.view.window?.makeKey()
  }

  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }
}
