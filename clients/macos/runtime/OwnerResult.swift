import AppKit
let app=NSApplication.shared
app.setActivationPolicy(.accessory)
app.activate(ignoringOtherApps:true)
let alert=NSAlert()
alert.messageText=CommandLine.arguments[1]
alert.informativeText=CommandLine.arguments[2]
alert.addButton(withTitle:"好")
alert.runModal()
