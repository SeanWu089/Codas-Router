import 'package:codas_mobile/network_onboarding.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

class FakeBridge implements OnboardingBridge {
  Map<String, dynamic> state = {'mode': 'uninitialized', 'coreRunning': false};
  final calls = <Map<String, dynamic>>[];
  bool closed = false;
  bool failJoin = false;
  @override
  Future<Map<String, dynamic>> call(Map<String, dynamic> request) async {
    calls.add(Map.of(request));
    switch (request['type']) {
      case 'create':
        state = {
          'mode': 'network',
          'networkId': 'fixture-network',
          'coreRunning': false,
        };
      case 'startCore':
        state = {...state, 'coreRunning': true};
      case 'stopCore':
        state = {...state, 'coreRunning': false};
      case 'join':
        if (failJoin) {
          state = {'mode': 'joining'};
          throw StateError('failed');
        }
        state = {'mode': 'member', 'networkId': 'fixture-network'};
      case 'checkMember':
        return {'verified': true};
      case 'verifyIngress':
        state = {
          ...state,
          'ingress': {'origin': request['origin'], 'kind': 'core-round-trip'},
        };
      case 'clearIngress':
        state = {...state, 'ingress': null};
      case 'invite':
        return {
          'invitation': 'fixture-invitation',
          if (request['requireVerifiedIngress'] == true)
            'coreOrigin': request['origin'],
        };
      case 'cancelInvitations':
        return {'activeCount': 0, 'canceledCount': 1};
      case 'probeTransport':
        return {'verified': true, 'transport': 'sse-probe'};
      case 'startPresence':
        state = {
          ...state,
          'presence': {'enabled': true, 'connected': true},
        };
      case 'stopPresence':
        state = {
          ...state,
          'presence': {'enabled': false, 'connected': false},
          'directoryGrant': null,
        };
      case 'grantDirectory':
        state = {
          ...state,
          'directoryGrant': {'path': request['path']},
        };
      case 'revokeDirectory':
        state = {...state, 'directoryGrant': null};
      case 'listMemberDirectory':
        return {
          'ok': true,
          'entries': [
            {'name': 'fixture.txt', 'type': 'file'},
          ],
          'truncated': false,
        };
    }
    return Map.of(state);
  }

  @override
  Future<void> close() async {
    closed = true;
  }
}

Widget app(FakeBridge bridge) => MaterialApp(
  home: NetworkOnboardingPage(
    bridge: bridge,
    legacyBuilder: (_) => const Scaffold(body: Text('Legacy screen')),
  ),
);

void main() {
  testWidgets(
    'fresh screen does not create or join without consent; Core start is separate',
    (tester) async {
      final bridge = FakeBridge();
      await tester.pumpWidget(app(bridge));
      await tester.pumpAndSettle();
      expect(find.text('Create a network'), findsOneWidget);
      expect(find.text('Join a network'), findsOneWidget);
      expect(bridge.calls.map((c) => c['type']), ['status']);
      await tester.tap(find.text('Create a network'));
      await tester.pumpAndSettle();
      expect(bridge.calls.last, {'type': 'create', 'localConsent': true});
      expect(find.text('Core 尚未启动'), findsOneWidget);
      await tester.tap(find.text('启动 Core'));
      await tester.pumpAndSettle();
      expect(find.text('Core 服务运行中'), findsOneWidget);
      await tester.tap(find.text('生成一次性邀请'));
      await tester.pumpAndSettle();
      expect(find.text('fixture-invitation'), findsOneWidget);
      await tester.tap(find.text('隐藏邀请'));
      await tester.pumpAndSettle();
      expect(find.text('fixture-invitation'), findsNothing);
      await tester.tap(find.text('撤销未使用邀请'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('取消'));
      await tester.pumpAndSettle();
      expect(
        bridge.calls.where((c) => c['type'] == 'cancelInvitations'),
        isEmpty,
      );
      await tester.tap(find.text('撤销未使用邀请'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('确认撤销'));
      await tester.pumpAndSettle();
      expect(bridge.calls.last, {
        'type': 'cancelInvitations',
        'localConsent': true,
      });
      expect(find.text('所有未使用邀请已撤销，已有成员不受影响。'), findsOneWidget);
      await tester.ensureVisible(find.text('停止 Core'));
      await tester.tap(find.text('停止 Core'));
      await tester.pumpAndSettle();
      expect(find.text('Core 尚未启动'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      expect(bridge.closed, true);
    },
  );
  testWidgets('HTTPS entry is verified explicitly before a remote invite', (
    tester,
  ) async {
    final bridge = FakeBridge()
      ..state = {
        'mode': 'network',
        'networkId': 'fixture-network',
        'coreRunning': true,
        'corePort': 17676,
      };
    await tester.pumpWidget(app(bridge));
    await tester.pumpAndSettle();
    expect(bridge.calls.map((c) => c['type']), ['status']);
    await tester.tap(find.text('公网入口配置'));
    await tester.pumpAndSettle();
    expect(find.text('生成公网邀请'), findsNothing);
    await tester.enterText(find.byType(TextField), 'https://core.example.com');
    await tester.ensureVisible(find.text('验证入口'));
    await tester.tap(find.text('验证入口'));
    await tester.pumpAndSettle();
    expect(bridge.calls.last, {
      'type': 'verifyIngress',
      'origin': 'https://core.example.com',
      'localConsent': true,
    });
    await tester.enterText(find.byType(TextField), 'https://other.example.com');
    await tester.ensureVisible(find.text('生成公网邀请'));
    await tester.tap(find.text('生成公网邀请'));
    await tester.pumpAndSettle();
    expect(bridge.calls.where((c) => c['type'] == 'invite'), isEmpty);
    await tester.enterText(find.byType(TextField), 'https://core.example.com');
    await tester.ensureVisible(find.text('生成公网邀请'));
    await tester.tap(find.text('生成公网邀请'));
    await tester.pumpAndSettle();
    expect(bridge.calls.last, {
      'type': 'invite',
      'localConsent': true,
      'requireVerifiedIngress': true,
      'origin': 'https://core.example.com',
    });
    expect(find.text('公网邀请地址'), findsOneWidget);
    await tester.ensureVisible(find.text('清除入口验证'));
    await tester.tap(find.text('清除入口验证'));
    await tester.pumpAndSettle();
    expect(find.text('生成公网邀请'), findsNothing);
  });
  testWidgets('existing RC8 profile enters legacy page without new identity', (
    tester,
  ) async {
    final bridge = FakeBridge()..state = {'mode': 'legacy'};
    await tester.pumpWidget(app(bridge));
    await tester.pumpAndSettle();
    expect(find.text('Legacy screen'), findsOneWidget);
    expect(bridge.calls.map((c) => c['type']), ['status']);
    expect(bridge.closed, true);
  });
  testWidgets(
    'invalid address rejected locally and interrupted join is not repeated',
    (tester) async {
      final bridge = FakeBridge()..failJoin = true;
      await tester.pumpWidget(app(bridge));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Join a network'));
      await tester.pumpAndSettle();
      await tester.enterText(
        find.byType(TextField).at(0),
        'http://unsafe.invalid',
      );
      await tester.tap(find.text('加入网络'));
      await tester.pumpAndSettle();
      expect(find.text('请输入有效的 HTTPS Core 地址。'), findsOneWidget);
      expect(bridge.calls.length, 1);
      await tester.enterText(
        find.byType(TextField).at(0),
        'https://core.example.com',
      );
      await tester.enterText(find.byType(TextField).at(1), 'fixture-network');
      await tester.enterText(
        find.byType(TextField).at(2),
        'fixture-invitation',
      );
      await tester.tap(find.text('加入网络'));
      await tester.pumpAndSettle();
      expect(find.text('上一次加入尚未确认。请勿重复使用邀请码。'), findsOneWidget);
      expect(bridge.calls.where((c) => c['type'] == 'join').length, 1);
      expect(find.text('Create a network'), findsNothing);
      expect(find.text('fixture-invitation'), findsNothing);
    },
  );
  testWidgets('member explicitly grants one directory and can revoke it', (
    tester,
  ) async {
    final bridge = FakeBridge()
      ..state = {'mode': 'member', 'networkId': 'fixture-network'};
    await tester.pumpWidget(app(bridge));
    await tester.pumpAndSettle();
    expect(find.text('授权目录预览'), findsNothing);
    await tester.tap(find.text('建立持续身份连接'));
    await tester.pumpAndSettle();
    expect(find.text('Online · 身份连接'), findsOneWidget);
    await tester.ensureVisible(find.text('授权目录预览'));
    await tester.tap(find.text('授权目录预览'));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField), 'C:/fixture/project');
    await tester.tap(find.text('授权'));
    await tester.pumpAndSettle();
    expect(bridge.calls.last, {
      'type': 'grantDirectory',
      'localConsent': true,
      'path': 'C:/fixture/project',
    });
    await tester.ensureVisible(find.text('撤销目录授权'));
    await tester.tap(find.text('撤销目录授权'));
    await tester.pumpAndSettle();
    expect(find.text('授权目录预览'), findsOneWidget);
    await tester.ensureVisible(find.text('断开身份连接'));
    await tester.tap(find.text('断开身份连接'));
    await tester.pumpAndSettle();
    expect(find.text('Offline · 身份连接'), findsOneWidget);
    expect(find.text('授权目录预览'), findsNothing);
  });
  testWidgets(
    'Core displays member-specific listing only on explicit request',
    (tester) async {
      final bridge = FakeBridge()
        ..state = {
          'mode': 'network',
          'networkId': 'fixture-network',
          'coreRunning': true,
          'members': [
            {'id': 'fixture-member', 'name': 'Fixture PC', 'connected': true},
          ],
        };
      await tester.pumpWidget(app(bridge));
      await tester.pumpAndSettle();
      await tester.ensureVisible(find.text('目录预览'));
      await tester.tap(find.text('目录预览'));
      await tester.pumpAndSettle();
      expect(bridge.calls.last, {
        'type': 'listMemberDirectory',
        'localConsent': true,
        'deviceId': 'fixture-member',
      });
      expect(find.text('fixture.txt'), findsOneWidget);
      await tester.scrollUntilVisible(
        find.text('隐藏结果'),
        100,
        scrollable: find.byType(Scrollable).first,
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('隐藏结果'));
      await tester.pumpAndSettle();
      expect(find.text('fixture.txt'), findsNothing);
    },
  );
  testWidgets('member identity verification is not execution readiness', (
    tester,
  ) async {
    final bridge = FakeBridge()
      ..state = {'mode': 'member', 'networkId': 'fixture-network'};
    await tester.pumpWidget(app(bridge));
    await tester.pumpAndSettle();
    expect(find.text('已保存成员身份，尚未验证'), findsOneWidget);
    await tester.tap(find.text('验证成员身份'));
    await tester.pumpAndSettle();
    expect(find.text('成员身份已验证'), findsOneWidget);
    await tester.tap(find.text('测试 SSE 连接'));
    await tester.pumpAndSettle();
    expect(find.text('SSE 探测通过，尚未建立持续连接。'), findsOneWidget);
    expect(find.text('启动 Core'), findsNothing);
  });
}
