import Foundation
import LocalAuthentication
import AppKit

guard CommandLine.arguments.count == 5 else { exit(1) }
let args = CommandLine.arguments
let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.activate(ignoringOtherApps: true)
let prompt = NSAlert()
prompt.messageText = "允许 Codas 在此 Mac 上执行命令？"
prompt.informativeText = """
网络：\(args[1])
设备：\(args[2])
工作目录：\(args[3])
截止时间：\(args[4])

允许修改文件并以当前用户身份执行命令。命令可能访问工作目录之外的数据。停止本机服务可终止本次访问，期间不支持远程撤销。
"""
prompt.addButton(withTitle: "取消")
prompt.addButton(withTitle: "验证并允许")
guard prompt.runModal() == .alertSecondButtonReturn else { exit(2) }
let context = LAContext()
context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason:"确认本次 Codas 工作区授权") { ok, _ in
    exit(ok ? 0 : 2)
}
RunLoop.main.run()
