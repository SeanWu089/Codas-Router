import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'agent_network.dart';
import 'main.dart' as design;

abstract interface class OnboardingBridge {
  Future<Map<String, dynamic>> call(Map<String, dynamic> request);
  Future<void> close();
}

/// IPC to the app's own worker; credentials never enter command arguments.
class NativeOnboardingBridge implements OnboardingBridge {
  Process? _child;
  Completer<Map<String, dynamic>>? _pending;
  int _sequence = 0;
  bool _closed = false;
  bool _calling = false;
  String? _proxyOrigin;
  String? _memberOrigin;
  bool _coreRunning = false;

  Future<Process> _start(String? origin) async {
    if (_closed || !Platform.isWindows) throw StateError('RUNTIME_UNAVAILABLE');
    if (_child != null && origin != null && origin != _proxyOrigin) {
      // Resolve the user's actual Windows proxy for remote member traffic.
      // Never restart an owned running Core to change a proxy configuration.
      if (_coreRunning) throw StateError('CORE_ACTIVE');
      final retiring = _child!;
      _child = null;
      try {
        await retiring.stdin.close();
        if (await retiring.exitCode.timeout(const Duration(seconds: 30)) != 0) {
          throw StateError('STOP_NOT_VERIFIED');
        }
      } catch (_) {
        _child = retiring;
        _closed = true;
        rethrow;
      }
    }
    if (_child != null) return _child!;
    final runtime = '${File(Platform.resolvedExecutable).parent.path}\\runtime';
    final node = '$runtime\\node.exe';
    final worker = '$runtime\\network-onboarding-worker.mjs';
    if (!await File(node).exists() || !await File(worker).exists()) {
      throw StateError('RUNTIME_UNAVAILABLE');
    }
    final proxy = await resolveAgentProxy(
      environment: Platform.environment,
      systemProxy: () async =>
          origin == null ? null : windowsSystemProxy(origin),
    );
    final child = await Process.start(
      node,
      ['--use-env-proxy', worker],
      workingDirectory: runtime,
      environment: proxy.environment,
      runInShell: false,
    );
    _child = child;
    _proxyOrigin = origin;
    child.stdout.transform(utf8.decoder).transform(const LineSplitter()).listen(
      (line) {
        try {
          final data = jsonDecode(line);
          if (data is! Map<String, dynamic> || _pending == null) return;
          if (data['type'] == 'fatal') {
            _fail();
            return;
          }
          if (data['id'] != _sequence) return;
          final pending = _pending!;
          _pending = null;
          if (data['ok'] == true && data['result'] is Map<String, dynamic>) {
            pending.complete(data['result'] as Map<String, dynamic>);
          } else {
            pending.completeError(StateError('ACTION_FAILED'));
          }
        } catch (_) {
          _fail();
        }
      },
      onError: (Object _) => _fail(),
    );
    child.stderr.listen((_) {}, onError: (Object _) {});
    unawaited(
      child.exitCode.then((_) {
        if (_child == child) {
          _child = null;
          _closed = true;
          _fail();
        }
      }),
    );
    return child;
  }

  void _fail() {
    final pending = _pending;
    _pending = null;
    if (pending != null && !pending.isCompleted) {
      pending.completeError(StateError('RUNTIME_CHANNEL_FAILED'));
    }
  }

  @override
  Future<Map<String, dynamic>> call(Map<String, dynamic> request) async {
    if (_calling || _closed) throw StateError('ACTION_IN_PROGRESS');
    _calling = true;
    try {
      final target = switch (request['type']) {
        'join' => validateCoordinatorOrigin(request['origin'] as String),
        'checkMember' || 'probeTransport' || 'startPresence' => _memberOrigin,
        _ => null,
      };
      if ([
            'checkMember',
            'probeTransport',
            'startPresence',
          ].contains(request['type']) &&
          target == null) {
        throw StateError('MEMBERSHIP_UNVERIFIED');
      }
      final child = await _start(target);
      if (_closed) {
        await child.stdin.close();
        throw StateError('RUNTIME_CLOSED');
      }
      final pending = Completer<Map<String, dynamic>>();
      _pending = pending;
      final id = ++_sequence;
      child.stdin.writeln(jsonEncode({...request, 'id': id}));
      final result = await pending.future.timeout(const Duration(seconds: 30));
      if (result.containsKey('coreRunning')) {
        _coreRunning = result['coreRunning'] == true;
      }
      if (result['mode'] == 'member') {
        _memberOrigin = validateCoordinatorOrigin(
          result['coreOrigin'] as String,
        );
      }
      return result;
    } finally {
      _pending = null;
      _calling = false;
    }
  }

  @override
  Future<void> close() async {
    _closed = true;
    final child = _child;
    if (child == null) return;
    await child.stdin.close();
    final exit = await child.exitCode.timeout(const Duration(seconds: 30));
    if (exit != 0) throw StateError('STOP_NOT_VERIFIED');
    _child = null;
  }
}

class NetworkOnboardingPage extends StatefulWidget {
  const NetworkOnboardingPage({
    super.key,
    required this.bridge,
    required this.legacyBuilder,
    this.nativeTray = false,
    this.allowLegacy = true,
  });

  final OnboardingBridge bridge;
  final WidgetBuilder legacyBuilder;
  final bool nativeTray;
  final bool allowLegacy;

  @override
  State<NetworkOnboardingPage> createState() => _NetworkOnboardingPageState();
}

class _NetworkOnboardingPageState extends State<NetworkOnboardingPage> {
  static const tray = MethodChannel('codas/windows/tray');
  Map<String, dynamic> status = {};
  Map<String, dynamic>? invitation;
  bool busy = false;
  bool joining = false;
  bool legacy = false;
  bool workerClosed = false;
  bool memberVerified = false;
  bool transportVerified = false;
  String notice = '';
  Map<String, dynamic>? directoryListing;
  String error = '';
  final origin = TextEditingController();
  final ingressOrigin = TextEditingController();
  final networkId = TextEditingController();
  final code = TextEditingController();
  final directory = TextEditingController();

  String get mode => status['mode'] as String? ?? 'loading';
  bool get running => status['coreRunning'] == true;
  bool get presenceEnabled => (status['presence'] as Map?)?['enabled'] == true;
  bool get presenceConnected =>
      (status['presence'] as Map?)?['connected'] == true;
  Timer? _poll;
  bool _statusPolling = false;

  @override
  void initState() {
    super.initState();
    if (widget.nativeTray) tray.setMethodCallHandler(_trayRequest);
    unawaited(_refresh());
    if (widget.nativeTray) {
      _poll = Timer.periodic(const Duration(seconds: 5), (_) {
        if (!mounted ||
            busy ||
            legacy ||
            _statusPolling ||
            (!running && !presenceEnabled && mode != 'dce')) {
          return;
        }
        setState(() => _statusPolling = true);
        unawaited(() async {
          try {
            final observed = await widget.bridge.call({'type': 'liveStatus'});
            if (mounted) setState(() => status = observed);
          } catch (_) {
            if (mounted) {
              setState(() {
                status = {
                  ...status,
                  if (mode == 'dce') 'coreRunning': false,
                  if (mode == 'dce') 'coreRole': 'recovering',
                  'presence': {'enabled': presenceEnabled, 'connected': false},
                  'members': [],
                  'directoryGrant': null,
                };
              });
            }
          } finally {
            if (mounted) setState(() => _statusPolling = false);
          }
        }());
      });
    }
  }

  Future<dynamic> _trayRequest(MethodCall call) async {
    if (call.method == 'requestExit' && !busy && !legacy && !_statusPolling) {
      try {
        await widget.bridge.close();
        workerClosed = true;
        if (!mounted) return;
        setState(() {
          status = {...status, 'coreRunning': false};
        });
        await _syncTray();
        await tray.invokeMethod<void>('exitApproved');
      } catch (_) {
        if (mounted) {
          setState(() {
            error = '尚未确认 Core 停止，未退出。';
          });
        }
      }
    }
  }

  Future<void> _syncTray() async {
    if (!widget.nativeTray || legacy) return;
    try {
      await tray.invokeMethod<void>('state', {
        'enabled':
            running ||
            busy ||
            presenceEnabled ||
            status['candidateRunning'] == true,
        'connected': false, // Membership does not mean remote execution.
        'pending': false, 'attention': error.isNotEmpty,
      });
    } on PlatformException {
      // Tray errors never alter authority or state.
    } on MissingPluginException {
      // The preview may run without a native tray in widget tests.
    }
  }

  Future<void> _legacy() async {
    if (!widget.allowLegacy) return;
    try {
      await widget.bridge.close();
      workerClosed = true;
      if (!mounted) return;
      if (widget.nativeTray) tray.setMethodCallHandler(null);
      setState(() => legacy = true);
    } catch (_) {
      if (mounted) {
        setState(() {
          error = '无法确认初始化服务已停止。';
        });
      }
    }
  }

  Future<void> _cancelInvitations() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('撤销所有未使用邀请？'),
        content: const Text('已经加入网络的成员不会受影响。'),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('确认撤销'),
          ),
        ],
      ),
    );
    if (confirmed == true && mounted) {
      await _perform('cancelInvitations', {'localConsent': true});
    }
  }

  Future<void> _grantDirectory() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('授权只读目录预览'),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Text(
              '仅允许 Core 查看此目录的首层文件和文件夹名称，10 分钟有效，断线后失效。不读取文件内容、不运行命令。',
            ),
            const SizedBox(height: 12),
            field(directory, '专用项目目录完整路径'),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(context, false),
            child: const Text('取消'),
          ),
          TextButton(
            onPressed: () => Navigator.pop(context, true),
            child: const Text('授权'),
          ),
        ],
      ),
    );
    if (confirmed == true && mounted) {
      await _perform('grantDirectory', {
        'localConsent': true,
        'path': directory.text.trim(),
      });
    }
  }

  Future<void> _refresh() => _perform('status');
  Future<void> _perform(
    String type, [
    Map<String, dynamic> data = const {},
  ]) async {
    if (busy || legacy || _statusPolling) return;
    setState(() {
      busy = true;
      error = '';
      notice = '';
      transportVerified = false;
      invitation = null;
      directoryListing = null;
    });
    unawaited(_syncTray());
    try {
      final result = await widget.bridge.call({'type': type, ...data});
      if (!mounted) return;
      if (type == 'invite') {
        setState(() => invitation = result);
      } else if (type == 'checkMember') {
        setState(() => memberVerified = result['verified'] == true);
      } else if (type == 'probeTransport') {
        setState(
          () => transportVerified =
              result['verified'] == true && result['transport'] == 'sse-probe',
        );
      } else if (type == 'cancelInvitations') {
        setState(() => notice = '所有未使用邀请已撤销，已有成员不受影响。');
      } else if (type == 'listMemberDirectory') {
        setState(() {
          directoryListing = result['ok'] == true ? result : null;
          if (directoryListing == null) notice = '未获得目录预览：成员未授权、断开或请求过期。';
        });
      } else {
        setState(() {
          status = result;
          memberVerified = false;
        });
        if (mode == 'legacy') await _legacy();
      }
    } catch (_) {
      if (!mounted) return;
      setState(() {
        error = switch (type) {
          'join' => '加入未确认。请检查网络状态，不会自动重试邀请。',
          'startCore' => 'Core 未启动。请检查本机状态或端口占用。',
          'verifyIngress' => '入口验证失败。请确认 HTTPS 地址与 Tunnel 指向本机 Core。',
          'checkMember' => '成员身份未确认。不会自动重新配对。',
          _ => '操作未确认，请检查状态后重试。',
        };
        memberVerified = false;
      });
      try {
        final observed = await widget.bridge.call({'type': 'status'});
        if (mounted) setState(() => status = observed);
      } catch (_) {}
    } finally {
      if (mounted) {
        if (type == 'join') code.clear();
        setState(() => busy = false);
        unawaited(_syncTray());
      }
    }
  }

  @override
  void dispose() {
    _poll?.cancel();
    origin.dispose();
    ingressOrigin.dispose();
    networkId.dispose();
    code.dispose();
    directory.dispose();
    if (!legacy && widget.nativeTray) tray.setMethodCallHandler(null);
    if (!workerClosed) {
      unawaited(widget.bridge.close().catchError((Object _) {}));
    }
    super.dispose();
  }

  Widget action(String title, VoidCallback onTap, {bool primary = true}) =>
      SizedBox(
        width: double.infinity,
        child: primary
            ? FilledButton(
                onPressed: busy || _statusPolling ? null : onTap,
                child: Text(title),
              )
            : OutlinedButton(
                onPressed: busy || _statusPolling ? null : onTap,
                child: Text(title),
              ),
      );

  Widget field(
    TextEditingController controller,
    String label, {
    bool secret = false,
  }) => Padding(
    padding: const EdgeInsets.only(bottom: 10),
    child: TextField(
      controller: controller,
      enabled: !busy,
      obscureText: secret,
      autocorrect: false,
      enableSuggestions: false,
      decoration: InputDecoration(
        labelText: label,
        border: const OutlineInputBorder(),
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    if (legacy) return widget.legacyBuilder(context);
    return Scaffold(
      body: SafeArea(
        child: ListView(
          padding: const EdgeInsets.all(24),
          children: [
            const Text(
              'codas.',
              style: TextStyle(
                fontFamily: 'CodasLogo',
                fontSize: 40,
                letterSpacing: -2,
              ),
            ),
            const SizedBox(height: 6),
            const Text(
              'Route the Project, Not Devices.',
              style: TextStyle(fontSize: 11, color: design.muted),
            ),
            const SizedBox(height: 24),
            if (mode == 'loading')
              const Text('正在读取本机初始化状态…')
            else if (mode == 'uninitialized' && !joining) ...[
              const Text(
                'Welcome to Codas',
                style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 8),
              const Text(
                '新建个人网络，或加入已有网络。',
                style: TextStyle(color: design.muted),
              ),
              const SizedBox(height: 18),
              action(
                'Create a network',
                () => _perform('create', {'localConsent': true}),
              ),
              action(
                'Join a network',
                () => setState(() => joining = true),
                primary: false,
              ),
              if (widget.allowLegacy)
                TextButton(
                  onPressed: busy ? null : _legacy,
                  child: const Text('连接旧版 Codas 网络'),
                ),
            ] else if (mode == 'uninitialized') ...[
              const Text(
                'Join a network',
                style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 12),
              field(origin, 'Core HTTPS 地址'),
              field(networkId, 'Network ID'),
              field(code, '一次性邀请码', secret: true),
              action('加入网络', () {
                try {
                  final address = validateCoordinatorOrigin(origin.text);
                  unawaited(
                    _perform('join', {
                      'origin': address,
                      'networkId': networkId.text.trim(),
                      'invitation': code.text.trim(),
                      'localConsent': true,
                    }),
                  );
                } catch (_) {
                  setState(() => error = '请输入有效的 HTTPS Core 地址。');
                }
              }),
              action(
                '返回',
                () => setState(() {
                  joining = false;
                  code.clear();
                }),
                primary: false,
              ),
            ] else if (mode == 'dce') ...[
              Text(
                running ? 'Core' : 'Non-Core',
                style: const TextStyle(
                  fontSize: 22,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 12),
              const Text('自动接管已启用'),
              Text('Epoch: ${status['coreEpoch'] ?? '—'}'),
            ] else if (mode == 'network') ...[
              const Text(
                'Your network',
                style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 12),
              Text(running ? 'Core 服务运行中' : 'Core 尚未启动'),
              const SizedBox(height: 8),
              const Text('Network ID', style: TextStyle(color: design.muted)),
              SelectableText(
                '${status['networkId'] ?? ''}',
                style: const TextStyle(fontSize: 12),
              ),
              const SizedBox(height: 12),
              action(
                running ? '停止 Core' : '启动 Core',
                () => _perform(running ? 'stopCore' : 'startCore', {
                  'localConsent': true,
                }),
              ),
              if (running)
                ExpansionTile(
                  tilePadding: EdgeInsets.zero,
                  title: const Text('公网入口配置'),
                  children: [
                    Text(
                      '将你自己的 Cloudflare Tunnel 指向 http://127.0.0.1:'
                      '${status['corePort'] ?? 17676}。',
                    ),
                    const Text('不会自动创建 Tunnel 或修改云端配置。验证仅证明本机往返可达。'),
                    const SizedBox(height: 10),
                    field(ingressOrigin, '公网 HTTPS 地址'),
                    action(
                      '验证入口',
                      () => _perform('verifyIngress', {
                        'origin': ingressOrigin.text.trim(),
                        'localConsent': true,
                      }),
                    ),
                    if (status['ingress'] is Map) ...[
                      const Text('最近一次往返验证通过（有效期 5 分钟；需其他设备实测）。'),
                      action(
                        '清除入口验证',
                        () => _perform('clearIngress', {'localConsent': true}),
                        primary: false,
                      ),
                      action('生成公网邀请', () {
                        final verified = status['ingress'] as Map;
                        if (ingressOrigin.text.trim().replaceFirst(
                              RegExp(r'/$'),
                              '',
                            ) !=
                            verified['origin']) {
                          setState(() => error = '地址已变更，请重新验证。');
                          return;
                        }
                        _perform('invite', {
                          'localConsent': true,
                          'requireVerifiedIngress': true,
                          'origin': verified['origin'],
                        });
                      }, primary: false),
                    ],
                  ],
                ),
              if (running)
                action(
                  '生成一次性邀请',
                  () => _perform('invite', {'localConsent': true}),
                  primary: false,
                ),
              if (running)
                action('撤销未使用邀请', _cancelInvitations, primary: false),
              if (running && status['members'] is List) ...[
                const SizedBox(height: 8),
                const Text('成员设备'),
                for (final member
                    in (status['members'] as List).whereType<Map>())
                  ListTile(
                    dense: true,
                    title: Text(member['name'] as String? ?? ''),
                    subtitle: Text(
                      member['connected'] == true ? 'Online · 身份连接' : 'Offline',
                    ),
                    trailing: TextButton(
                      onPressed:
                          busy || _statusPolling || member['connected'] != true
                          ? null
                          : () => _perform('listMemberDirectory', {
                              'localConsent': true,
                              'deviceId': member['id'],
                            }),
                      child: const Text('目录预览'),
                    ),
                  ),
                if (directoryListing != null) ...[
                  const Text('已授权目录 · 首层名称'),
                  for (final entry
                      in (directoryListing!['entries'] as List? ?? [])
                          .whereType<Map>())
                    Text(
                      entry['name'] as String? ?? '',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                    ),
                  if (directoryListing!['truncated'] == true)
                    const Text('仅展示部分条目'),
                  TextButton(
                    onPressed: () => setState(() => directoryListing = null),
                    child: const Text('隐藏结果'),
                  ),
                ],
              ],
              if (invitation != null) ...[
                if (invitation!['coreOrigin'] is String) ...[
                  const Text('公网邀请地址'),
                  SelectableText(invitation!['coreOrigin'] as String),
                ],
                const Text(
                  '10 分钟内有效，仅可使用一次。请私下分享。',
                  style: TextStyle(fontSize: 11),
                ),
                SelectableText(
                  '${invitation!['invitation'] ?? ''}',
                  style: const TextStyle(fontSize: 12),
                ),
                TextButton(
                  onPressed: () => setState(() => invitation = null),
                  child: const Text('隐藏邀请'),
                ),
              ],
            ] else if (mode == 'member') ...[
              const Text(
                'Network member',
                style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 10),
              Text(memberVerified ? '成员身份已验证' : '已保存成员身份，尚未验证'),
              SelectableText(
                '${status['networkId'] ?? ''}',
                style: const TextStyle(fontSize: 12),
              ),
              action('验证成员身份', () => _perform('checkMember')),
              const SizedBox(height: 8),
              Text(presenceConnected ? 'Online · 身份连接' : 'Offline · 身份连接'),
              action(
                presenceEnabled ? '断开身份连接' : '建立持续身份连接',
                () => _perform(
                  presenceEnabled ? 'stopPresence' : 'startPresence',
                  {'localConsent': true},
                ),
              ),
              const Text('身份连接不授权读取文件或执行命令。'),
              if (presenceConnected) ...[
                if (status['directoryGrant'] is Map) ...[
                  Text(
                    '只读授权：${(status['directoryGrant'] as Map)['path'] ?? ''}',
                  ),
                  action(
                    '撤销目录授权',
                    () => _perform('revokeDirectory', {'localConsent': true}),
                    primary: false,
                  ),
                ] else
                  action('授权目录预览', _grantDirectory, primary: false),
              ],
              action(
                '测试 SSE 连接',
                () => _perform('probeTransport'),
                primary: false,
              ),
              if (transportVerified) const Text('SSE 探测通过，尚未建立持续连接。'),
            ] else ...[
              const Text(
                '需要检查本机状态',
                style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
              ),
              const SizedBox(height: 10),
              Text(
                mode == 'joining'
                    ? '上一次加入尚未确认。请勿重复使用邀请码。'
                    : '检测到旧版、冲突或未完成的状态，未自动创建或覆盖。',
              ),
              action('重新检查', _refresh, primary: false),
            ],
            if (busy) const LinearProgressIndicator(),
            if (notice.isNotEmpty) Text(notice),
            if (error.isNotEmpty) ...[
              const SizedBox(height: 10),
              Text(
                error,
                style: const TextStyle(color: design.red, fontSize: 12),
              ),
              if (mode == 'loading') action('重新检查', _refresh, primary: false),
            ],
            const SizedBox(height: 14),
            const Text(
              '初始化预览 · 公网入口需自行配置并验证，远程任务尚未启用。',
              style: TextStyle(color: design.muted, fontSize: 11),
            ),
          ],
        ),
      ),
    );
  }
}
