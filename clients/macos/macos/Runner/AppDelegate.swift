import Cocoa
import CoreFoundation
import FlutterMacOS
import Network

// UI-only process handoff. The independent launchd runtime is not controlled here.
enum UIHandoff {
  static let args = CommandLine.arguments
  static var isTestBundle: Bool {
    !FileManager.default.fileExists(atPath: Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/CodasRuntime").path)
  }
  static var smokeParent: Bool { isTestBundle && args.contains("--codas-ui-restart-smoke") }
  static var smokeChild: Bool { isTestBundle && args.contains("--codas-ui-restart-smoke-child") }
  static func location(_ id: UUID) -> URL {
    FileManager.default.temporaryDirectory.appendingPathComponent("codas-ui-handoff-" + id.uuidString, isDirectory: true)
  }
  static var incoming: URL? {
    guard let i = args.firstIndex(of: "--codas-ui-relaunch-ticket"), i + 1 < args.count,
          let id = UUID(uuidString: args[i + 1]) else { return nil }
    let url = location(id)
    guard let a = try? FileManager.default.attributesOfItem(atPath: url.path),
          a[.type] as? FileAttributeType == .typeDirectory,
          (a[.ownerAccountID] as? NSNumber)?.uint32Value == getuid(),
          let mode = a[.posixPermissions] as? NSNumber, mode.intValue & 0o077 == 0 else { return nil }
    return url
  }
  static func validOrder(_ value: Any?) -> [String]? {
    guard let ids = value as? [String], ids.count <= 500,
          Set(ids).count == ids.count, ids.allSatisfy({ !$0.isEmpty && $0.utf8.count <= 512 }) else { return nil }
    return ids
  }
  static var incomingOrder: [String]? {
    guard let url = incoming?.appendingPathComponent("order.json"),
          let bytes = try? Data(contentsOf: url), bytes.count <= 300000,
          let value = try? JSONSerialization.jsonObject(with: bytes) else { return nil }
    return validOrder(value)
  }
}

@main
class AppDelegate: FlutterAppDelegate, NSPopoverDelegate {
  private var statusItem: NSStatusItem?
  private var dotsView: DeviceStatusDotsView?
  private let popover = NSPopover()
  private var channel: FlutterMethodChannel?
  private var indicator = MenuIndicator()
  private let pathMonitor = NWPathMonitor()
  private var ready = false
  private var handingOff = false
  private var handoffTimer: Timer?
  private var child: Process?
  private var smokeAnchor: NSWindow?
  private var inputEventMonitor: Any?
  private var forwardedLeftPress = false
  private var orderMemory = UIHandoff.incomingOrder ?? []
  private let presentationDefaultsKey = "CodasPresentationDeviceOrder"
  private let panelSize = PanelPresentation.initialSize

  override func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)
    guard let window = mainFlutterWindow,
          let controller = window.contentViewController as? FlutterViewController else { return }
    window.orderOut(nil)
    window.contentViewController = nil
    controller.view.frame = NSRect(origin: .zero, size: panelSize)
    popover.contentSize = panelSize
    popover.behavior = UIHandoff.smokeParent || UIHandoff.smokeChild ? .applicationDefined : .transient
    popover.animates = !UIHandoff.smokeParent && !UIHandoff.smokeChild
    popover.contentViewController = controller
    popover.delegate = self
    // AppKit can deliver hover events to FlutterView while dropping button
    // events on the responder chain of an NSPopover. Route only Flutter's
    // own content events to its controller, consuming each event once.
    inputEventMonitor = NSEvent.addLocalMonitorForEvents(
      matching: [.leftMouseDown, .leftMouseDragged, .leftMouseUp]
    ) { [weak self] event in
      guard let self, self.popover.isShown, !self.handingOff,
            let controller = self.popover.contentViewController as? FlutterViewController,
            let window = controller.view.window, event.window === window else { return event }
      let view = controller.view
      switch event.type {
      case .leftMouseDown:
        let point = view.convert(event.locationInWindow, from: nil)
        guard view.bounds.contains(point), let hit = view.hitTest(point),
              hit === view || String(describing: type(of: hit)) == "FlutterView" else { return event }
        self.forwardedLeftPress = true
        controller.mouseDown(with: event)
      case .leftMouseDragged:
        guard self.forwardedLeftPress else { return event }
        controller.mouseDragged(with: event)
      case .leftMouseUp:
        guard self.forwardedLeftPress else { return event }
        self.forwardedLeftPress = false
        controller.mouseUp(with: event)
      default:
        return event
      }
      if CommandLine.arguments.contains("--codas-ui-input-diagnostics") {
        NSLog("CODAS_UI_FORWARDED_INPUT type=%d", Int(event.type.rawValue))
      }
      return nil
    }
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
    if !UIHandoff.isTestBundle {
      pathMonitor.pathUpdateHandler = { [weak self] path in
        let next: MenuIndicator.Path
        switch path.status {
        case .satisfied: next = .available
        case .unsatisfied: next = .unavailable
        default: next = .connecting
        }
        DispatchQueue.main.async {
          self?.indicator.networkChanged(next)
          self?.updateIcon()
        }
      }
      pathMonitor.start(queue: .main)
    }
    bindUI(controller)
    NSLog("CODAS_MENU_READY")
    NSLog("CODAS_UI_PANEL_SIZE %d %d", Int(panelSize.width), Int(panelSize.height))
    if UIHandoff.smokeParent || (UIHandoff.isTestBundle && CommandLine.arguments.contains("--codas-menu-smoke")) {
      let sample = (0..<6).map { ["id": "test-\($0)", "name": "Device \($0)", "presence": $0 == 0 ? "online" : "offline"] }
      guard dotsView?.lights == [.yellow] else { return }
      let connected = ["enabled": true, "connected": true]
      indicator.receiveState(connected)
      indicator.receiveDevices(sample)
      updateIcon()
      guard dotsView?.lights == [.green, .gray, .gray, .gray] else { return }
      NSLog("CODAS_MENU_FOUR_DOTS_OK")
      indicator.networkChanged(.unavailable)
      updateIcon()
      guard dotsView?.lights == [.red], statusItem?.length == 27 else { return }
      indicator.networkChanged(.available)
      indicator.receiveDevices(sample)
      updateIcon()
      guard dotsView?.lights == [.yellow] else { return }
      indicator.receiveState(connected)
      indicator.receiveDevices(Array(sample.dropFirst()))
      updateIcon()
      guard dotsView?.lights == [.gray, .gray, .gray, .gray],
            statusItem?.button?.toolTip?.contains("本机已连接") == true else { return }
      NSLog("CODAS_MENU_LOCAL_PRIORITY_OK")
      indicator = MenuIndicator()
      updateIcon()
      DispatchQueue.main.async {
        if self.showPopoverForTest() {
          NSLog("CODAS_MENU_POPOVER_SHOWN")
          if !UIHandoff.smokeParent {
            self.popover.performClose(nil)
            NSApp.terminate(nil)
          }
        }
      }
    }
    _ = controller.engine.run(withEntrypoint: nil)
  }

  private func bindUI(_ controller: FlutterViewController) {
    let bridge = FlutterMethodChannel(name: "codas/mac/menu", binaryMessenger: controller.engine.binaryMessenger)
    channel = bridge
    bridge.setMethodCallHandler { [weak self] call, result in
      guard let self else { result(FlutterMethodNotImplemented); return }
      // The retiring interface cannot accept user actions during handoff.
      if self.handingOff && !["state", "devices"].contains(call.method) {
        result(FlutterError(code: "UI_BUSY", message: nil, details: nil)); return
      }
      switch call.method {
      case "state":
        self.indicator.receiveState(call.arguments as? [String: Any])
        self.updateIcon()
        result(nil)
      case "devices":
        self.indicator.receiveDevices(call.arguments as? [[String: Any]])
        self.updateIcon()
        result(nil)
      case "getDeviceOrder":
        if UIHandoff.smokeParent || UIHandoff.smokeChild || UIHandoff.incoming != nil {
          result(self.orderMemory)
        } else {
          result(UserDefaults.standard.stringArray(forKey: self.presentationDefaultsKey) ?? [])
        }
      case "saveDeviceOrder":
        guard let ids = UIHandoff.validOrder(call.arguments) else {
          result(FlutterError(code: "INVALID_UI_ORDER", message: nil, details: nil)); return
        }
        self.orderMemory = ids
        if !UIHandoff.smokeParent && !UIHandoff.smokeChild {
          UserDefaults.standard.set(ids, forKey: self.presentationDefaultsKey)
        }
        result(nil)
      case "uiReady":
        if self.ready { result(nil); return }
        let payload = call.arguments as? [String: Any]
        self.orderMemory = UIHandoff.validOrder(payload?["order"]) ?? self.orderMemory
        self.ready = true
        result(nil)
        NSLog("CODAS_UI_READY")
        if UIHandoff.incoming != nil {
          DispatchQueue.main.async { self.confirmReplacement() }
        } else if !UIHandoff.isTestBundle && !CommandLine.arguments.contains("--background") {
          DispatchQueue.main.async { _ = self.showPopover() }
        } else if UIHandoff.smokeParent {
          guard PanelPresentation.decode(Data(#"{"width":370,"height":520}"#.utf8)) == NSSize(width: 370, height: 520),
                PanelPresentation.decode(Data(#"{"width":370,"height":999}"#.utf8)) == nil,
                PanelPresentation.decode(Data(#"{"width":370,"height":480,"allowAccess":true}"#.utf8)) == nil else { return }
          NSLog("CODAS_UI_PRESENTATION_OK")
          self.orderMemory = ["test-order-2", "test-order-1"]
          DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.restartUI() }
        }
      case "restartUI":
        guard self.ready, !self.handingOff else {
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
    guard ready, !handingOff, let executable = Bundle.main.executableURL else { return }
    let id = UUID()
    let dir = UIHandoff.location(id)
    let process = Process()
    do {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: false,
                                              attributes: [.posixPermissions: 0o700])
      let order = try JSONSerialization.data(withJSONObject: orderMemory)
      try order.write(to: dir.appendingPathComponent("order.json"), options: .atomic)
      process.executableURL = executable
      process.arguments = ["--codas-ui-relaunch-ticket", id.uuidString]
      if UIHandoff.smokeParent { process.arguments?.append("--codas-ui-restart-smoke-child") }
      process.standardInput = FileHandle.nullDevice
      if UIHandoff.smokeParent {
        let log = dir.appendingPathComponent("child.log")
        FileManager.default.createFile(atPath: log.path, contents: nil)
        let output = try FileHandle(forWritingTo: log)
        process.standardOutput = output
        process.standardError = output
      } else {
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
      }
      let wasShown = popover.isShown
      handingOff = true
      popover.performClose(nil)
      smokeAnchor?.orderOut(nil)
      statusItem?.isVisible = false
      try process.run()
      child = process
      NSLog("CODAS_UI_RELAUNCH_BEGIN old=%d new=%d", getpid(), process.processIdentifier)
      let deadline = Date().addingTimeInterval(25)
      handoffTimer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] timer in
        guard let self else { timer.invalidate(); return }
        let ack = dir.appendingPathComponent("ready.json")
        if process.isRunning, let data = try? Data(contentsOf: ack), data.count <= 300000,
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           obj["pid"] as? Int == Int(process.processIdentifier),
           UIHandoff.validOrder(obj["order"]) == self.orderMemory,
           obj["ready"] as? Bool == true {
          timer.invalidate()
          self.handoffTimer = nil
          if UIHandoff.smokeParent {
            guard obj["height"] as? Int == 520, obj["visible"] as? Bool == true else {
              self.recoverHandoff(process, dir: dir, wasShown: wasShown); return
            }
            NSLog("CODAS_UI_ORDER_PRESERVED")
            NSLog("CODAS_UI_PRESENTATION_APPLIED")
            NSLog("CODAS_UI_REPLACEMENT_VISIBLE")
            // Let the smoke child close normally, and require a clean exit.
            try? Data().write(to: dir.appendingPathComponent("finish"), options: .atomic)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
              self.finishSmoke(process, dir: dir, deadline: Date().addingTimeInterval(5))
            }
          } else {
            try? FileManager.default.removeItem(at: dir)
            NSLog("CODAS_UI_RESTART_OK old=%d new=%d", getpid(), process.processIdentifier)
            // No stop-access command. launchd and its workers remain running.
            NSApp.terminate(nil)
          }
        } else if !process.isRunning || Date() >= deadline {
          timer.invalidate()
          self.handoffTimer = nil
          self.recoverHandoff(process, dir: dir, wasShown: wasShown)
        }
      }
    } catch {
      try? FileManager.default.removeItem(at: dir)
      handingOff = false
      statusItem?.isVisible = true
      NSLog("CODAS_UI_RESTART_ROLLBACK")
    }
  }

  private func finishSmoke(_ process: Process, dir: URL, deadline: Date) {
    if !process.isRunning {
      if process.terminationStatus == 0 {
        NSLog("CODAS_UI_RESTART_OK old=%d new=%d", getpid(), process.processIdentifier)
        try? FileManager.default.removeItem(at: dir)
        NSApp.terminate(nil)
      } else {
        recoverHandoff(process, dir: dir, wasShown: false)
      }
    } else if Date() >= deadline {
      recoverHandoff(process, dir: dir, wasShown: false)
    } else {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
        self.finishSmoke(process, dir: dir, deadline: deadline)
      }
    }
  }

  private func recoverHandoff(_ process: Process, dir: URL, wasShown: Bool) {
    if process.isRunning { process.terminate() }
    if UIHandoff.smokeParent, let text = try? String(contentsOf: dir.appendingPathComponent("child.log"), encoding: .utf8) {
      for line in text.split(separator: "\n").filter({ $0.contains("CODAS_") || $0.contains("ERROR:flutter") }).prefix(15) {
        NSLog("%@", String(line))
      }
    }
    try? FileManager.default.removeItem(at: dir)
    child = nil
    handingOff = false
    statusItem?.isVisible = true
    if wasShown && !popover.isShown { togglePopover(nil) }
    NSLog("CODAS_UI_RESTART_ROLLBACK")
    if UIHandoff.smokeParent { NSApp.terminate(nil) }
  }

  private func confirmReplacement() {
    guard let dir = UIHandoff.incoming, statusItem != nil else { return }
    let shown = UIHandoff.smokeChild ? showPopoverForTest() : showPopover()
    NSLog("CODAS_UI_CHILD_SHOW %d", shown ? 1 : 0)
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
      let visible = self.popover.isShown
      guard !UIHandoff.smokeChild || visible,
            let bytes = try? JSONSerialization.data(withJSONObject: [
              "pid": Int(getpid()), "order": self.orderMemory, "ready": true,
              "visible": visible, "height": Int(self.panelSize.height)
            ]) else {
        NSLog("CODAS_UI_CHILD_NOT_VISIBLE")
        return
      }
      do {
        try bytes.write(to: dir.appendingPathComponent("ready.json"), options: .atomic)
        NSLog("CODAS_UI_CHILD_ACK")
      } catch {
        NSLog("CODAS_UI_CHILD_ACK_FAILED")
        return
      }
      if UIHandoff.smokeChild {
        self.handoffTimer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { timer in
          if FileManager.default.fileExists(atPath: dir.appendingPathComponent("finish").path) {
            timer.invalidate()
            self.popover.performClose(nil)
            self.smokeAnchor?.orderOut(nil)
            NSApp.terminate(nil)
          }
        }
      }
    }
  }

  // Keep Finder/Spotlight usable when macOS hides or crowds out the menu item.
  // A small native anchor hosts the same popover; no second engine is created.
  private func showFallbackPopover() -> Bool {
    if smokeAnchor == nil {
      guard let screen = NSScreen.main ?? NSScreen.screens.first else { return false }
      let frame = screen.visibleFrame
      let rect = NSRect(x: frame.maxX - 92, y: frame.maxY - 48, width: 80, height: 44)
      let window = NSWindow(contentRect: rect, styleMask: [.titled],
                            backing: .buffered, defer: false)
      window.title = "Codas"
      window.isReleasedWhenClosed = false
      window.level = .floating
      window.titlebarAppearsTransparent = true
      window.standardWindowButton(.closeButton)?.isHidden = true
      window.standardWindowButton(.miniaturizeButton)?.isHidden = true
      window.standardWindowButton(.zoomButton)?.isHidden = true
      smokeAnchor = window
    }
    smokeAnchor?.makeKeyAndOrderFront(nil)
    if let anchor = smokeAnchor?.contentView {
      popover.show(relativeTo: anchor.bounds, of: anchor, preferredEdge: .minY)
      popover.contentViewController?.view.window?.makeKey()
    }
    if popover.isShown { NSLog("CODAS_UI_FALLBACK_ANCHOR") }
    else { smokeAnchor?.orderOut(nil) }
    return popover.isShown
  }

  private func showPopoverForTest() -> Bool {
    UIHandoff.smokeChild ? showFallbackPopover() : showPopover()
  }

  private func showPopover() -> Bool {
    if popover.isShown {
      NSApp.activate(ignoringOtherApps: true)
      popover.contentViewController?.view.window?.makeKey()
      return true
    }
    guard !handingOff else { return false }
    NSApp.activate(ignoringOtherApps: true)
    if let button = statusItem?.button, button.window != nil {
      popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
      popover.contentViewController?.view.window?.makeKey()
      if popover.isShown {
        NSLog("CODAS_UI_STATUS_ANCHOR")
        return true
      }
    }
    return showFallbackPopover()
  }

  func popoverDidShow(_ notification: Notification) {
    // A transient status-bar popover may become visible before AppKit makes
    // its Flutter content the key responder. Complete focus after the show.
    guard let controller = popover.contentViewController,
          let window = controller.view.window else { return }
    window.makeKey()
    window.makeFirstResponder(controller.view)
    DispatchQueue.main.async { [weak self, weak window] in
      guard let self, self.popover.isShown, let window,
            self.popover.contentViewController?.view.window === window else { return }
      window.makeKey()
      if let view = self.popover.contentViewController?.view {
        window.makeFirstResponder(view)
      }
      NSLog("CODAS_UI_FOCUS key=%d active=%d", window.isKeyWindow ? 1 : 0, NSApp.isActive ? 1 : 0)
    }
  }

  func popoverDidClose(_ notification: Notification) {
    forwardedLeftPress = false
    smokeAnchor?.orderOut(nil)
  }

  override func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if !popover.isShown { _ = showPopover() }
    return false
  }

  private func updateIcon() {
    MainActor.assumeIsolated {
      guard let button = statusItem?.button, let dotsView else { return }
      let tooltip = indicator.tooltip
      button.toolTip = tooltip
      button.setAccessibilityLabel(tooltip)
      button.alphaValue = 1
      statusItem?.length = dotsView.update(lights: indicator.lights, height: button.bounds.height)
    }
  }

  @objc private func togglePopover(_ sender: Any?) {
    if handingOff { return }
    if popover.isShown { popover.performClose(sender); return }
    _ = showPopover()
  }

  override func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
  override func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }
}

enum PanelPresentation {
  static let initialSize: NSSize = {
    let fallback = NSSize(width: 370, height: 450)
    if UIHandoff.smokeChild && UIHandoff.incoming != nil { return NSSize(width: 370, height: 520) }
    if UIHandoff.smokeParent { return fallback }
    guard let root = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first,
          let bundleID = Bundle.main.bundleIdentifier else { return fallback }
    let file = root.appendingPathComponent(bundleID).appendingPathComponent("ui-presentation.json")
    guard let values = try? file.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
          values.isRegularFile == true, values.isSymbolicLink != true,
          let length = values.fileSize, length <= 4096,
          let handle = try? FileHandle(forReadingFrom: file) else { return fallback }
    defer { try? handle.close() }
    guard let bytes = try? handle.read(upToCount: 4097), bytes.count <= 4096 else { return fallback }
    return decode(bytes) ?? fallback
  }()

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

extension MenuIndicator.Light {
    var color: NSColor {
        switch self {
        case .yellow: return .systemYellow
        case .red: return .systemRed
        case .green: return .systemGreen
        case .gray: return .systemGray
        }
    }
}

/// Separate views keep the original template asset and colored dots independent.
@MainActor
final class DeviceStatusDotsView: NSView {
    private let icon = NSImageView()
    private(set) var lights: [MenuIndicator.Light] = []
    override var isFlipped: Bool { true }
    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    init(image: NSImage?) {
        super.init(frame: .zero)
        icon.image = image
        icon.imageScaling = .scaleProportionallyDown
        addSubview(icon)
    }
    required init?(coder: NSCoder) { nil }

    func update(lights: [MenuIndicator.Light], height: CGFloat) -> CGFloat {
        self.lights = lights
        let width: CGFloat = 25 + (lights.isEmpty ? 0 : 2)
        frame = NSRect(x: 0, y: 0, width: width, height: height)
        icon.frame = NSRect(x: lights.isEmpty ? 2 : 1, y: (height - 21) / 2, width: 21, height: 21)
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
        let total = CGFloat(lights.count) * (diameter + spacing) - spacing
        for (index, light) in lights.enumerated() {
            let rect = NSRect(x: bounds.width - 5, y: (bounds.height - total) / 2 + CGFloat(index) * (diameter + spacing), width: diameter, height: diameter)
            light.color.setFill()
            NSBezierPath(ovalIn: rect).fill()
            NSColor.labelColor.withAlphaComponent(0.25).setStroke()
            let outline = NSBezierPath(ovalIn: rect.insetBy(dx: 0.25, dy: 0.25))
            outline.lineWidth = 0.5
            outline.stroke()
        }
    }
}
