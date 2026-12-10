import Cocoa
import FlutterMacOS

// Retain the engine independently of the window/popover attachment.
func makeCodasUIController() -> FlutterViewController {
  let engine = FlutterEngine(name: "codas-ui", project: nil, allowHeadlessExecution: true)
  let controller = FlutterViewController(engine: engine, nibName: nil, bundle: nil)
  RegisterGeneratedPlugins(registry: controller)
  return controller
}

class MainFlutterWindow: NSWindow {
  override func awakeFromNib() {
    let flutterViewController = makeCodasUIController()
    var windowFrame = self.frame
    windowFrame.size = NSSize(width: 370, height: 480)
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)
    self.center()


    super.awakeFromNib()
  }
}
