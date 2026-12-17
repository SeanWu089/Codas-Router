import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow {
  override func awakeFromNib() {
    var windowFrame = self.frame
    windowFrame.size = PanelPresentation.initialSize
    self.setFrame(windowFrame, display: false)
    let controller = FlutterViewController()
    self.contentViewController = controller
    self.center()
    RegisterGeneratedPlugins(registry: controller)
    super.awakeFromNib()
  }
}
