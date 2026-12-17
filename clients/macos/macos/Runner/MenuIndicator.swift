// The local connection owns the entire light column. Peer presence never
// determines the local connection, the Core role, or execution permissions.
struct MenuIndicator {
    enum Path { case available, unavailable, connecting }
    enum Light: Equatable { case yellow, red, green, gray }
    enum Mode: Equatable { case disabled, connecting, disconnected, online }

    private enum Link { case starting, disabled, retrying, failed, connected }
    private var link: Link = .starting
    private var path: Path = .available
    private var rows: [Peer]?

    struct Peer: Equatable {
        let name: String
        let presence: String
        var light: Light { presence == "online" ? .green : .gray }
        var title: String {
            switch presence {
            case "online": return "在线"
            case "offline": return "离线"
            default: return "状态未知"
            }
        }
    }

    // A path becoming available does not prove that the WSS has rejoined.
    // Discard cached rows until the bridge reports both state and devices.
    mutating func networkChanged(_ next: Path) {
        path = next
        if next != .available {
            rows = nil
            if link == .connected { link = .retrying }
        }
    }

    mutating func receiveState(_ state: [String: Any]?) {
        guard let enabled = state?["enabled"] as? Bool,
              let connected = state?["connected"] as? Bool else {
            link = .failed
            rows = nil
            return
        }
        if !enabled {
            link = state?["attention"] as? Bool == true ? .failed : .disabled
        } else if !connected || path != .available {
            // An enabled, disconnected Preview automatically retries. The
            // bridge also sets attention during retries, so it is not fatal.
            link = .retrying
        } else {
            link = .connected
        }
        if link != .connected { rows = nil }
    }

    mutating func receiveDevices(_ devices: [[String: Any]]?) {
        guard link == .connected, path == .available else { return }
        rows = devices?.compactMap { row in
            guard row["id"] is String, let name = row["name"] as? String else { return nil }
            return Peer(name: name, presence: row["presence"] as? String ?? "unknown")
        }
    }

    var mode: Mode {
        if link == .disabled { return .disabled }
        if path == .unavailable || link == .failed { return .disconnected }
        if link == .connected, rows != nil { return .online }
        return .connecting
    }

    static let limit = 4
    var lights: [Light] {
        switch mode {
        case .disabled: return []
        case .disconnected: return [.red]
        case .connecting: return [.yellow]
        case .online: return (rows ?? []).prefix(Self.limit).map(\.light)
        }
    }

    var tooltip: String {
        let prefix = "Codas · "
        switch mode {
        case .disabled: return prefix + "本机访问已关闭"
        case .disconnected: return prefix + (path == .unavailable ? "本机网络已断开" : "本机连接不可用")
        case .connecting: return prefix + (link == .retrying ? "本机正在重新连接" : "本机正在连接")
        case .online:
            let peers = rows ?? []
            var lines = [prefix + "本机已连接"]
            for (index, peer) in peers.enumerated() {
                lines.append("\(index + 1). \(peer.name) · \(peer.title)")
            }
            if peers.count > Self.limit { lines.append("状态栏显示前 \(Self.limit) 台设备") }
            return lines.joined(separator: "\n")
        }
    }
}
