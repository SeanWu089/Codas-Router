import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:codas_mobile/agent_desktop.dart';
import 'package:codas_mobile/core_device_info.dart';
import 'package:codas_network_view/network_overview.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await (FontLoader('CodasLogo')
        ..addFont(rootBundle.load('packages/codas_mobile/assets/brand/Roboto-Black.ttf')))
      .load();
  final model = MacServiceModel();
  runApp(AgentDesktop(model: model, macPreview: true, configuration: (_) => SetupPanel(model)));
}

class MacServiceModel extends AgentModel {
  MacServiceModel() : super(loadLocalProfile: false) {
    unawaited(refresh());
    Timer.periodic(const Duration(seconds: 2), (_) => unawaited(refresh()));
  }

  final runtime = '${File(Platform.resolvedExecutable).parent.parent.path}/Resources/CodasRuntime';
  bool _running = false;
  bool _busy = false;
  @override
  bool get enabled => _running;

  @override
  CoreDisplayDevice? get coreDevice {
    final core = networkView?.core;
    return core == null ? null : CoreDisplayDevice(core.name, core.platform, core.formFactor);
  }

  Future<void> control(List<String> arguments) async {
    if (_busy) return;
    _busy = true;
    try {
      final result = await Process.run(
        '$runtime/bin/node',
        ['$runtime/controller.mjs', ...arguments],
      ).timeout(const Duration(seconds: 22));
      final data = jsonDecode(result.stdout.toString().trim()) as Map<String, dynamic>;
      if (result.exitCode != 0) {
        error = data['error']?.toString() ?? 'LOCAL_RUNTIME_UNAVAILABLE';
        return;
      }
      error = '';
      paired = data['configured'] == true;
      _running = data['enabled'] == true;
      final online = data['connected'] == true;
      phase = !_running ? 'off' : online ? 'connected' : 'connecting';
      electedRole = data['role']?.toString();
      backendStatus = online ? 'reachable' : 'unchecked';
      networkView = NetworkOverview.parse(data['view']) ?? networkView?.stale();
    } catch (_) {
      error = 'LOCAL_RUNTIME_UNAVAILABLE';
      phase = _running ? 'reconnecting' : 'off';
      networkView = networkView?.stale();
    } finally {
      _busy = false;
      changed();
    }
  }

  Future<void> refresh() => control(['status']);
  @override
  Future<void> start({required String origin, required String root, required String pairing}) =>
      control(['start']);
  @override
  Future<void> stop() => control(['stop']);
}

class SetupPanel extends StatefulWidget {
  const SetupPanel(this.model, {super.key});
  final MacServiceModel model;
  @override
  State<SetupPanel> createState() => _SetupPanelState();
}

class _SetupPanelState extends State<SetupPanel> {
  final deviceState = TextEditingController();
  final proxy = TextEditingController();
  bool saving = false;
  String message = '';

  @override
  void dispose() {
    deviceState.dispose();
    proxy.dispose();
    super.dispose();
  }

  Future<void> save() async {
    setState(() => saving = true);
    await widget.model.control(['configure', deviceState.text.trim(), proxy.text.trim()]);
    if (!mounted) return;
    setState(() {
      saving = false;
      message = switch (widget.model.error) {
        '' => '配置已验证。返回首页开启访问。',
        'PROXY_UNAVAILABLE' || 'PROXY_INVALID' => '检查本机 HTTP 代理地址和运行状态。',
        'STOP_BEFORE_CONFIGURE' => '请在首页关闭访问后再修改配置。',
        _ => '无法加载已批准的 DCE 配置。请检查设备状态目录及授权文件。',
      };
    });
  }

  @override
  Widget build(BuildContext context) => ListView(
    padding: const EdgeInsets.fromLTRB(4, 20, 4, 20),
    children: [
      const Text('选择本机已批准的 DCE 设备状态。首次加入的设备需先由所有者批准。'),
      const SizedBox(height: 20),
      TextField(controller: deviceState, decoration: const InputDecoration(labelText: 'DCE 状态目录')),
      const SizedBox(height: 12),
      TextField(controller: proxy, decoration: const InputDecoration(labelText: '本机 HTTP 代理 URL')),
      const SizedBox(height: 18),
      FilledButton(onPressed: saving ? null : save, child: const Text('验证并保存')),
      if (message.isNotEmpty) ...[const SizedBox(height: 12), Text(message)],
    ],
  );
}
