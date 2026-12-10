import Cocoa
import CoreFoundation
import FlutterMacOS

@main
class AppDelegate: FlutterAppDelegate {
  private var statusItem: NSStatusItem?
  private var dotsView: DeviceStatusDotsView?
  private let popover = NSPopover()
  private var channel: FlutterMethodChannel?
  private var devices: [[String: Any]] = []
  private var connected = false
  private var enabled = false
  private var uiGeneration = 1
  private var nextUIID = 1
  private var uiReady = false
  private var previousUI: (FlutterViewController, FlutterMethodChannel, Int, [[String: Any]], Bool, Bool)?
  private var presentationTimer: Timer?
  private var panelSize = NSSize(width: 370, height: 480)
  private let presentationDefaultsKey = "CodasPresentationDeviceOrder"
  private var smoke: Bool { CommandLine.arguments.contains("--codas-ui-restart-smoke") }
  private var orderMemory: [String] = []


  override func applicationDidFinishLaunching(_ notification: Notification) {
    // FlutterAppDelegate does not implement this optional NSApplicationDelegate callback.
    NSApp.setActivationPolicy(.accessory)
    guard let window = mainFlutterWindow,
          let controller = window.contentViewController as? FlutterViewController else { return }
    window.orderOut(nil)
    window.contentViewController = nil
    controller.view.frame = NSRect(x: 0, y: 0, width: 370, height: 480)
    popover.contentSize = NSSize(width: 370, height: 480)
    popover.behavior = .transient
    popover.animates = true
    popover.contentViewController = controller
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    statusItem = item
    item.button?.target = self
    item.button?.action = #selector(togglePopover(_:))
    item.button?.sendAction(on: [.leftMouseUp, .rightMouseUp])
    if let button = item.button {
      let view = DeviceStatusDotsView(image: CodasPeerArtwork.templateImage())
      button.image = nil
      button.title = ""
      button.addSubview(view)
      dotsView = view
    }
    updateIcon()
    bindUI(controller, generation: uiGeneration)
    applyLocalPresentation()
    presentationTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
      self?.applyLocalPresentation()
    }
    // Start the isolate without waiting for the first menu-bar click.
    _ = controller.engine.run(withEntrypoint: nil)
    NSLog("CODAS_MENU_READY")
    if CommandLine.arguments.contains("--codas-menu-smoke") || smoke {
      DispatchQueue.main.async { [weak self] in
        guard let self else { return }
        let sample = (0..<6).map { ["id": "test-\($0)", "name": "Device \($0)", "presence": $0 == 0 ? "online" : "offline"] }
        self.devices = sample
        self.updateIcon()
        guard self.dotsView?.visibleCount == 4 else { return }
        NSLog("CODAS_MENU_FOUR_DOTS_OK")
        self.devices = []
        self.updateIcon()
        self.togglePopover(nil)
        if self.popover.isShown {
          NSLog("CODAS_MENU_POPOVER_SHOWN")
          if !self.smoke {
            self.popover.performClose(nil)
            NSApp.terminate(nil)
          }
        }
      }
    }
  }

  private func applyLocalPresentation() {
    // Only bounded, display-only data; never read code, network, or permission settings.
    guard !smoke, let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
          let bundleID = Bundle.main.bundleIdentifier else { return }
    let file = root.appendingPathComponent(bundleID).appendingPathComponent("ui-presentation.json")
    guard let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
          values.isRegularFile == true, values.isSymbolicLink != true,
          let length = values.fileSize, length <= 4096,
          let handle = try? FileHandle(forReadingFrom: file) else { return }
    defer { try? handle.close() }
    guard let bytes = try? handle.read(upToCount: 4097),
          bytes.count <= 4096, let next = PanelPresentation.decode(bytes) else { return }
    setPanelSize(next)
  }

  private func setPanelSize(_ next: NSSize) {
    guard panelSize != next else { return }
    panelSize = next
    popover.contentSize = next
    NSLog("CODAS_UI_PANEL_SIZE %d %d", Int(next.width), Int(next.height))
  }

  private func bindUI(_ controller: FlutterViewController, generation: Int) {
    let bridge = FlutterMethodChannel(name: "codas/mac/menu", binaryMessenger: controller.engine.binaryMessenger)
    channel = bridge
    bridge.setMethodCallHandler { [weak self] call, result in
      guard let self, generation == self.uiGeneration else {
        result(FlutterError(code: "STALE_UI", message: nil, details: nil)); return
      }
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
      case "getDeviceOrder":
        result(self.smoke ? self.orderMemory : UserDefaults.standard.stringArray(forKey: self.presentationDefaultsKey) ?? [])
      case "saveDeviceOrder":
        guard let ids = call.arguments as? [String], ids.count <= 500,
              Set(ids).count == ids.count, ids.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 512 }) else {
          result(FlutterError(code: "INVALID_UI_ORDER", message: nil, details: nil)); return
        }
        if self.smoke { self.orderMemory = ids }
        else { UserDefaults.standard.set(ids, forKey: self.presentationDefaultsKey) }
        result(nil)
      case "uiReady":
        self.uiReady = true
        result(nil)
        NSLog("CODAS_UI_READY generation=%d", generation)
        if let prior = self.previousUI {
          if self.smoke {
            guard let payload = call.arguments as? [String: Any],
                  payload["order"] as? [String] == self.orderMemory else { return }
            NSLog("CODAS_UI_ORDER_PRESERVED")
          }
          self.previousUI = nil
          // Let the current message return before releasing the retired engine.
          DispatchQueue.main.async {
            prior.1.setMethodCallHandler(nil)
            prior.0.engine.viewController = nil
            prior.0.engine.shutDownEngine()
            NSLog("CODAS_UI_RESTART_OK generation=%d", generation)
            if self.smoke { NSApp.terminate(nil) }
          }
        } else if self.smoke && generation == 1 {
          DispatchQueue.main.async {
            guard PanelPresentation.decode(Data(#"{"width":370,"height":520}"#.utf8)) == NSSize(width: 370, height: 520),
                  PanelPresentation.decode(Data(#"{"width":370,"height":999}"#.utf8)) == nil,
                  PanelPresentation.decode(Data(#"{"width":370,"height":480,"allowAccess":true}"#.utf8)) == nil else { return }
            self.setPanelSize(NSSize(width: 370, height: 520))
            guard self.popover.contentSize.height == 520 else { return }
            self.setPanelSize(NSSize(width: 370, height: 480))
            NSLog("CODAS_UI_PRESENTATION_OK")
            self.orderMemory = ["test-order-2", "test-order-1"]
            self.restartUI()
          }
        }
      case "restartUI":
        guard self.uiReady, self.previousUI == nil else {
          result(FlutterError(code: "UI_BUSY", message: nil, details: nil)); return
        }
        result(nil)
        DispatchQueue.main.async { self.restartUI() }
      case "exitApproved":
        result(nil)
        NSApp.terminate(nil)
      default:
        result(FlutterMethodNotImplemented)
      }
    }
  }

  private func restartUI() {
    guard uiReady, previousUI == nil,
          let old = popover.contentViewController as? FlutterViewController,
          let oldChannel = channel else { return }
    let wasShown = popover.isShown
    let originalGeneration = uiGeneration
    previousUI = (old, oldChannel, originalGeneration, devices, enabled, connected)
    uiReady = false
    nextUIID += 1
    uiGeneration = nextUIID
    let target = uiGeneration
    let next = makeCodasUIController()
    if wasShown { popover.performClose(nil) }
    bindUI(next, generation: target)
    next.view.frame = NSRect(origin: .zero, size: panelSize)
    popover.contentViewController = next
    popover.contentSize = panelSize
    _ = next.engine.run(withEntrypoint: nil)
    if wasShown { togglePopover(nil) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 30) { [weak self] in
      guard let self, self.uiGeneration == target, let prior = self.previousUI else { return }
      // Keep the last healthy controller if the replacement cannot report ready.
      let shown = self.popover.isShown
      if shown { self.popover.performClose(nil) }
      self.channel?.setMethodCallHandler(nil)
      self.popover.contentViewController = prior.0
      self.popover.contentSize = self.panelSize
      self.channel = prior.1
      self.uiGeneration = prior.2
      self.devices = prior.3
      self.enabled = prior.4
      self.connected = prior.5
      self.updateIcon()
      self.uiReady = true
      self.previousUI = nil
      next.engine.viewController = nil
      next.engine.shutDownEngine()
      if shown { self.togglePopover(nil) }
      NSLog("CODAS_UI_RESTART_ROLLBACK")
    }
  }

  // Finder/Spotlight activation must also provide a visible entry point.
  override func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !popover.isShown { togglePopover(nil) }
    return false
  }

  private func updateIcon() {
    MainActor.assumeIsolated {
    guard let button = statusItem?.button, let dotsView else { return }
    let entries = DeviceStatusDot.entries(devices)
    let title = !enabled ? "访问关闭" : connected ? "已连接" : "正在连接"
    let tooltip = DeviceStatusDot.tooltip(entries, title: title)
    button.toolTip = tooltip
    button.setAccessibilityLabel(tooltip)
    button.alphaValue = 1
    statusItem?.length = dotsView.update(entries: entries, partial: false, height: button.bounds.height)
    }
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


enum PanelPresentation {
  static func decode(_ bytes: Data) -> NSSize? {
    guard bytes.count <= 4096,
          let raw = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any],
          Set(raw.keys) == Set(["width", "height"]),
          let w = raw["width"] as? NSNumber, let h = raw["height"] as? NSNumber,
          CFGetTypeID(w) != CFBooleanGetTypeID(), CFGetTypeID(h) != CFBooleanGetTypeID(),
          w.doubleValue.rounded() == w.doubleValue, h.doubleValue.rounded() == h.doubleValue,
          (320.0...440.0).contains(w.doubleValue), (420.0...640.0).contains(h.doubleValue) else { return nil }
    return NSSize(width: w.doubleValue, height: h.doubleValue)
  }
}

enum CodasPeerArtwork {
    static let dots: [(CGFloat, CGFloat, CGFloat)] = [
        (60,27,10),(25,87,10),(48.3,47,4),(36.7,67,4),
        (48.3,87,4),(71.7,87,4),(71.7,47,4),(83.3,67,4),(95,87,10)
    ]
    @MainActor static func templateImage() -> NSImage {
        let image = NSImage(size: NSSize(width: 21, height: 21), flipped: true) { rect in
            NSColor.black.setFill()
            let scale = min(rect.width, rect.height) / 120
            for (x,y,r) in dots {
                NSBezierPath(ovalIn: NSRect(x: rect.minX + (x-r)*scale,
                    y: rect.minY + (y-r)*scale, width: r*2*scale, height: r*2*scale)).fill()
            }
            return true
        }
        image.isTemplate = true
        return image
    }
}

struct DeviceStatusDot {
    let id: String
    let name: String
    let online: Bool
    let state: String
    static let limit = 4

    // DCE adapter: preserve the panel's ordering and treat unknown as offline.
    static func entries(_ rows: [[String: Any]]) -> [DeviceStatusDot] {
        rows.compactMap { row in
            guard let id = row["id"] as? String,
                  let name = row["name"] as? String else { return nil }
            let presence = row["presence"] as? String ?? "unknown"
            return DeviceStatusDot(id: id, name: name, online: presence == "online",
                state: presence == "online" ? "Online" : presence == "offline" ? "Offline" : "Offline (unverified)")
        }
    }

    static func tooltip(_ entries: [DeviceStatusDot], title: String) -> String {
        var lines = ["Codas-mac · " + title]
        lines += entries.enumerated().map { index, entry in
            "\(index + 1). \(entry.name): \(entry.state)" + (index >= limit ? " (menu only)" : "")
        }
        if entries.count > limit { lines.append("Showing first \(limit) of \(entries.count) devices; open panel for all devices.") }
        return lines.joined(separator: "\n")
    }
}

/// Separate views keep the original template asset and colored dots independent.
@MainActor
final class DeviceStatusDotsView: NSView {
    private let icon = NSImageView()
    private var entries: [DeviceStatusDot] = []
    var visibleCount: Int { entries.count }
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    init(image: NSImage?) {
        super.init(frame: .zero)
        icon.image = image
        icon.imageScaling = .scaleProportionallyDown
        addSubview(icon)
    }
    required init?(coder: NSCoder) { nil }

    func update(entries: [DeviceStatusDot], partial: Bool, height: CGFloat) -> CGFloat {
        self.entries = Array(entries.prefix(DeviceStatusDot.limit))
        let width: CGFloat = 25 + (entries.isEmpty ? 0 : 8)
        frame = NSRect(x: 0, y: 0, width: width, height: height)
        icon.frame = NSRect(x: 2, y: (height - 21) / 2, width: 21, height: 21)
        needsDisplay = true
        return width
    }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        if icon.image == nil {
            ("◈" as NSString).draw(at: NSPoint(x: 3, y: 2), withAttributes: [.foregroundColor: NSColor.labelColor])
        }
        let diameter: CGFloat = 3
        let spacing: CGFloat = 1
        let total = CGFloat(entries.count) * (diameter + spacing) - spacing
        for (index, entry) in entries.enumerated() {
            let rect = NSRect(x: bounds.width - 6, y: (bounds.height - total) / 2 + CGFloat(index) * (diameter + spacing), width: diameter, height: diameter)
            (entry.online ? NSColor.systemGreen : NSColor.systemGray).setFill()
            NSBezierPath(ovalIn: rect).fill()
            NSColor.labelColor.withAlphaComponent(0.25).setStroke()
            let outline = NSBezierPath(ovalIn: rect.insetBy(dx: 0.25, dy: 0.25))
            outline.lineWidth = 0.5
            outline.stroke()
        }
    }
}
