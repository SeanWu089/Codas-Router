// swiftc macos/Runner/MenuIndicator.swift test/MenuIndicatorTests.swift -o <test executable>
@main
struct MenuIndicatorTests {
    static func main() {
        let ready = ["enabled": true, "connected": true]
        let retry = ["enabled": true, "connected": false, "attention": true]
        let peers = [
            ["id":"1", "name":"First", "presence":"online"],
            ["id":"2", "name":"Second", "presence":"offline"]
        ]
        var tray = MenuIndicator()
        precondition(tray.lights == [.yellow])
        tray.receiveDevices(peers)
        precondition(tray.lights == [.yellow])
        tray.receiveState(["enabled":true, "connected":false])
        precondition(tray.lights == [.yellow])
        tray.receiveState(ready)
        precondition(tray.lights == [.yellow])
        tray.receiveDevices(peers)
        precondition(tray.lights == [.green, .gray])
        tray.receiveState(retry)
        tray.receiveDevices(peers)
        precondition(tray.lights == [.yellow] && !tray.tooltip.contains("First"))
        tray.networkChanged(.unavailable)
        tray.receiveState(ready)
        tray.receiveDevices(peers)
        precondition(tray.lights == [.red] && !tray.tooltip.contains("Second"))
        tray.receiveState(retry)
        precondition(tray.lights == [.red])
        tray.networkChanged(.connecting)
        precondition(tray.lights == [.yellow])
        tray.networkChanged(.available)
        tray.receiveDevices(peers)
        precondition(tray.lights == [.yellow])
        tray.receiveState(ready)
        precondition(tray.lights == [.yellow])
        tray.receiveDevices([peers[1],peers[1]])
        precondition(tray.lights == [.gray, .gray] && tray.tooltip.contains("本机已连接"))
        tray.receiveDevices([peers[1], peers[0], ["id":"3", "name":"Third"], peers[1], peers[0]])
        precondition(tray.lights == [.gray, .green, .gray, .gray])
        precondition(tray.tooltip.contains("Third · 状态未知"))
        tray.receiveState(nil)
        precondition(tray.lights == [.red])
        tray.receiveState(retry)
        precondition(tray.lights == [.yellow])
        tray.receiveState(["enabled":false, "connected":false, "attention":true])
        precondition(tray.lights == [.red])
        tray.receiveState(["enabled":false, "connected":false])
        tray.networkChanged(.unavailable)
        tray.receiveDevices(peers)
        precondition(tray.lights.isEmpty && tray.mode == .disabled)
        print("PASS local-first menu indicator transitions")
    }
}
