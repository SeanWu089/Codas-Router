import AppKit
import Foundation
let app=NSApplication.shared
app.setActivationPolicy(.accessory)
app.activate(ignoringOtherApps:true)
let paths=Array(CommandLine.arguments.dropFirst())
guard paths.count<=16 else { exit(1) }
let alert=NSAlert()
alert.messageText="Codas · 选择本次授权目录"
alert.informativeText="请勾选全部需要保留的目录，随后通过 Chrome 验证 Owner。确认后，本次选择会替换原授权，长期有效直至撤销。目录包含子目录，可读写文件并以本机账户权限执行命令。目录限制不等于系统沙箱。"
let stack=NSStackView()
stack.orientation = .vertical
stack.alignment = .leading
stack.spacing=7
let buttons=paths.map { item -> NSButton in
    let check=NSButton(checkboxWithTitle:item,target:nil,action:nil)
    check.state = .off
    check.toolTip=item
    check.cell?.lineBreakMode = .byTruncatingMiddle
    check.widthAnchor.constraint(lessThanOrEqualToConstant:660).isActive=true
    stack.addArrangedSubview(check)
    return check
}
stack.frame=NSRect(origin:.zero,size:stack.fittingSize)
alert.accessoryView=stack
alert.addButton(withTitle:"继续验证")
alert.addButton(withTitle:"取消")
alert.addButton(withTitle:"撤销本机授权")
final class Choice: NSObject {
    @objc func changed(_ sender:NSButton) {
        alert.buttons[0].isEnabled=buttons.contains { $0.state == .on }
    }
}
let choice=Choice()
alert.buttons[0].isEnabled=false
for button in buttons { button.target=choice; button.action=#selector(Choice.changed(_:)) }
let response=alert.runModal()
if response == .alertThirdButtonReturn {
    let confirm=NSAlert()
    confirm.messageText="撤销这台 Mac 的所有 Owner V2 工作目录授权？"
    confirm.informativeText="撤销后，新的工作区调用会被拒绝。"
    confirm.addButton(withTitle:"取消")
    confirm.addButton(withTitle:"撤销")
    guard confirm.runModal() == .alertSecondButtonReturn else {exit(1)}
    print("revoke")
} else {
    let selected=buttons.indices.filter { buttons[$0].state == .on }
    guard response == .alertFirstButtonReturn,!selected.isEmpty else {exit(1)}
    print(selected.map(String.init).joined(separator:","))
}
