import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:codas_mobile/agent_desktop.dart';
import 'package:codas_mobile/core_device_info.dart';
import 'package:codas_network_view/network_overview.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'directory_panel.dart';

const menuBridge = MethodChannel('codas/mac/menu');

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await (FontLoader('CodasLogo')..addFont(
        rootBundle.load('packages/codas_mobile/assets/brand/Roboto-Black.ttf'),
      ))
      .load();
  final model = MacServiceModel();
  await model.refresh();
  model.beginPolling();
  runApp(
    AgentDesktop(
      model: model,
      macPreview: true,
      trayChannel: menuBridge,
      initialPage: model.paired ? AgentPanelPage.home : AgentPanelPage.config,
      configuration: (_) => SetupPanel(model),
      workDirectories: (_) => WorkDirectories(model),
    ),
  );
}

class MacServiceModel extends AgentModel {
  MacServiceModel() : super(loadLocalProfile: false);
  final runtime =
      '${File(Platform.resolvedExecutable).parent.parent.path}/Resources/CodasRuntime';
  int workspaceUntil = 0;
  bool _running = false;
  bool _busy = false;
  Timer? _timer;
  String stateDirectory = '', proxyUrl = '';
  List<String> approvedRoots = [], requestedRoots = ['~/Desktop'];

  void beginPolling() {
    _timer ??= Timer.periodic(
      const Duration(seconds: 3),
      (_) => unawaited(refresh()),
    );
  }

  @override
  bool get enabled => _running;
  @override
  CoreDisplayDevice? get coreDevice {
    final core = networkView?.core;
    return core == null
        ? null
        : CoreDisplayDevice(core.name, core.platform, core.formFactor);
  }

  List<String> paths(Object? raw, List<String> prior) =>
      raw is List && raw.every((p) => p is String)
      ? List<String>.from(raw)
      : prior;

  Future<bool> control(List<String> arguments) async {
    // Serialize UI mutations against status reads. No concurrent config writes.
    final deadline = DateTime.now().add(const Duration(seconds: 25));
    while (_busy &&
        arguments.first != 'status' &&
        DateTime.now().isBefore(deadline)) {
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
    if (_busy) return false;
    _busy = true;
    try {
      final result = await Process.run('$runtime/bin/node', [
        '$runtime/controller.mjs',
        ...arguments,
      ]).timeout(Duration(seconds: arguments.first == 'approve-local' ? 110 : 22));
      final data =
          jsonDecode(result.stdout.toString().trim()) as Map<String, dynamic>;
      if (result.exitCode != 0) {
        error = data['error']?.toString() ?? 'LOCAL_RUNTIME_UNAVAILABLE';
        return false;
      }
      error = '';
      paired = data['configured'] == true;
      workspaceUntil = (data['workspaceUntil'] as int?) ?? 0;
      _running = data['enabled'] == true;
      final online = data['connected'] == true;
      phase = !_running
          ? 'off'
          : online
          ? 'connected'
          : 'connecting';
      electedRole = data['role']?.toString();
      backendStatus = online ? 'reachable' : 'unchecked';
      networkView = NetworkOverview.parse(data['view']) ?? networkView?.stale();
      stateDirectory = data['state']?.toString() ?? stateDirectory;
      proxyUrl = data['proxy']?.toString() ?? proxyUrl;
      approvedRoots = paths(data['approvedRoots'], approvedRoots);
      requestedRoots = paths(data['requestedRoots'], requestedRoots);
      try {
        await menuBridge.invokeMethod<void>('devices', [
          for (final device in networkView?.devices ?? <NetworkDevice>[])
            if (device.id != networkView?.localId)
              {
                'name': device.name,
                'presence': networkView?.fresh == true
                    ? device.presence.name
                    : 'unknown',
              },
        ]);
      } on PlatformException {
        // Menu-bar presentation is not an access grant.
      } on MissingPluginException {
        // Debug previews may run without the native menu bridge.
      }
      return true;
    } catch (_) {
      error = 'LOCAL_RUNTIME_UNAVAILABLE';
      phase = _running ? 'reconnecting' : 'off';
      networkView = networkView?.stale();
      return false;
    } finally {
      _busy = false;
      changed();
    }
  }

  Future<void> refresh() async {
    await control(['status']);
  }

  Future<bool> requestRoots(List<String> roots) =>
      control(['request-roots', jsonEncode(roots)]);
  @override
  Future<void> start({
    required String origin,
    required String root,
    required String pairing,
  }) async {
    await control(['start']);
  }

  @override
  Future<void> stop() async {
    await control(['stop']);
  }

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }
}

String scopeError(String code) => switch (code) {
  'STOP_BEFORE_CONFIGURE' => '请先关闭访问，再修改连接配置。',
  'PROXY_UNAVAILABLE' || 'PROXY_INVALID' => '检查本机 HTTP 代理。',
  'PROTECTED_ROOT' => '此目录涉及受保护位置，不能申请。',
  'DIRECTORY_UNAVAILABLE' || 'NOT_DIRECTORY' => '请填写存在的文件夹路径。',
  'OVERLAPPING_ROOT' || 'ROOT_ALREADY_COVERED' => '目录与其他申请范围重叠。',
  _ => '未能保存，请检查本机配置和目录路径。',
};

Widget effectiveScope(MacServiceModel model) => ListenableBuilder(
  listenable: model,
  builder: (context, _) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      const Text(
        '当前批准的访问范围',
        style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
      ),
      const SizedBox(height: 8),
      Container(
        padding: const EdgeInsets.all(13),
        decoration: BoxDecoration(
          color: soft,
          borderRadius: BorderRadius.circular(14),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (model.approvedRoots.isEmpty)
              const Text(
                '尚无已批准的目录',
                style: TextStyle(fontSize: 12, color: muted),
              )
            else
              for (final root in model.approvedRoots)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Row(
                    children: [
                      const Icon(Icons.folder_outlined, size: 19, color: ink),
                      const SizedBox(width: 9),
                      Expanded(
                        child: Text(root, style: const TextStyle(fontSize: 12)),
                      ),
                    ],
                  ),
                ),
          ],
        ),
      ),
      const SizedBox(height: 7),
      Text(
        model._running && model.workspaceUntil > DateTime.now().millisecondsSinceEpoch
            ? '本机执行权限截止 ${DateTime.fromMillisecondsSinceEpoch(model.workspaceUntil).toString().substring(0, 16)}。停止服务可提前结束。'
            : '默认仅允许读取测试文件。临时执行权限只适用于已登记目录。',
        style: TextStyle(fontSize: 11, color: muted, height: 1.4),
      ),
    ],
  ),
);

class WorkDirectories extends StatefulWidget {
  const WorkDirectories(this.model, {super.key});
  final MacServiceModel model;
  @override
  State<WorkDirectories> createState() => _WorkDirectoriesState();
}

class _WorkDirectoriesState extends State<WorkDirectories> {
  late final draft = DirectoryDraft(widget.model.requestedRoots);
  bool saving = false;
  String message = '';
  @override
  void dispose() {
    draft.dispose();
    super.dispose();
  }

  Future<void> save() async {
    setState(() => saving = true);
    final ok = await widget.model.requestRoots(draft.paths);
    if (!mounted) return;
    if (ok) draft.reset(widget.model.requestedRoots);
    setState(() {
      saving = false;
      message = ok ? '申请已保存，实际授权保持不变。' : scopeError(widget.model.error);
    });
  }

  @override
  Widget build(BuildContext context) => ListView(
    padding: const EdgeInsets.only(top: 24, bottom: 12),
    children: [
      effectiveScope(widget.model),
      const SizedBox(height: 22),
      DirectoryPanel(draft: draft, embedded: true, requestOnly: true),
      const SizedBox(height: 16),
      FilledButton(
        onPressed: saving ? null : save,
        child: const Text('保存目录申请'),
      ),
      if (!widget.model._running && widget.model.approvedRoots.isNotEmpty)
        OutlinedButton(
          onPressed: saving ? null : () async {
            setState(() => saving = true);
            final ok = await widget.model.control(['approve-local']);
            if (!mounted) return;
            setState(() {
              saving = false;
              message = ok ? '正在启动，请核对上方授权截止时间。' : switch (widget.model.error) {
                'DCE_OWNER_CONSENT_REQUIRED' => '未完成本机验证，未授权。',
                'DCE_OWNER_SIGNER_MISMATCH' => '本机签名身份与网络不匹配。',
                _ => '未能启用，请检查本机签名身份和服务状态。',
              };
            });
          },
          child: const Text('验证并启动本机执行 · 1 小时'),
        ),
      if (message.isNotEmpty)
        Padding(
          padding: const EdgeInsets.only(top: 9),
          child: Text(
            message,
            style: const TextStyle(fontSize: 12, color: muted),
          ),
        ),
    ],
  );
}

class SetupPanel extends StatefulWidget {
  const SetupPanel(this.model, {super.key});
  final MacServiceModel model;
  @override
  State<SetupPanel> createState() => _SetupPanelState();
}

class _SetupPanelState extends State<SetupPanel> {
  late final deviceState = TextEditingController(
    text: widget.model.stateDirectory,
  );
  late final proxy = TextEditingController(text: widget.model.proxyUrl);
  late final draft = DirectoryDraft(widget.model.requestedRoots);
  late bool advanced = !widget.model.paired;
  bool saving = false;
  String message = '';
  @override
  void dispose() {
    deviceState.dispose();
    proxy.dispose();
    draft.dispose();
    super.dispose();
  }

  Future<void> save() async {
    setState(() => saving = true);
    final model = widget.model;
    bool ok = true;
    if (!model.paired ||
        deviceState.text.trim() != model.stateDirectory ||
        proxy.text.trim() != model.proxyUrl) {
      ok = await model.control([
        'configure',
        deviceState.text.trim(),
        proxy.text.trim(),
      ]);
    }
    if (ok) ok = await model.requestRoots(draft.paths);
    if (!mounted) return;
    if (ok) draft.reset(model.requestedRoots);
    setState(() {
      saving = false;
      message = ok ? '连接配置已验证；目录申请已保存，实际授权未变更。' : scopeError(model.error);
    });
  }

  @override
  Widget build(BuildContext context) => ListView(
    padding: const EdgeInsets.only(top: 24, bottom: 12),
    children: [
      Container(
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(
          color: soft,
          borderRadius: BorderRadius.circular(14),
        ),
        child: Row(
          children: [
            const Icon(Icons.laptop_mac_rounded, size: 26),
            const SizedBox(width: 12),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    '本机设备',
                    style: TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
                  ),
                  const SizedBox(height: 4),
                  Text(
                    widget.model.paired ? '已配对 · 复用设备身份' : '新设备 · 首次连接需所有者批准',
                    style: const TextStyle(fontSize: 12, color: muted),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
      const SizedBox(height: 20),
      DirectoryPanel(draft: draft, embedded: true, requestOnly: true),
      const SizedBox(height: 12),
      if (widget.model.paired) ...[
        effectiveScope(widget.model),
        const SizedBox(height: 12),
      ],
      InkWell(
        onTap: () => setState(() => advanced = !advanced),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 12),
          child: Row(
            children: [
              const Icon(Icons.tune_rounded, size: 18, color: muted),
              const SizedBox(width: 9),
              const Expanded(
                child: Text(
                  '高级连接配置',
                  style: TextStyle(fontSize: 13, color: muted),
                ),
              ),
              Icon(
                advanced ? Icons.expand_less : Icons.expand_more,
                color: muted,
              ),
            ],
          ),
        ),
      ),
      if (advanced) ...[
        TextField(
          controller: deviceState,
          decoration: const InputDecoration(
            labelText: 'DCE 状态目录',
            hintText: '已获批准的设备状态目录',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 12),
        TextField(
          controller: proxy,
          decoration: const InputDecoration(
            labelText: '本机 HTTP 代理 URL',
            helperText: '已优先读取系统代理',
            border: OutlineInputBorder(),
          ),
        ),
        const SizedBox(height: 12),
      ],
      FilledButton(onPressed: saving ? null : save, child: const Text('验证并保存')),
      if (message.isNotEmpty)
        Padding(
          padding: const EdgeInsets.only(top: 10),
          child: Text(
            message,
            style: const TextStyle(fontSize: 12, color: muted),
          ),
        ),
    ],
  );
}
