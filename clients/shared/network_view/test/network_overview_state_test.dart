import 'package:codas_network_view/network_overview.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, Object?> member(
  String id,
  String platform, {
  bool online = true,
  bool eligible = true,
}) => {
  'id': id,
  'name': id,
  'platform': platform,
  'formFactor': platform == 'android' ? 'phone' : 'desktop',
  'presence': online ? 'online' : 'offline',
  'eligible': eligible,
};

NetworkOverview? snapshot(
  List<Map<String, Object?>> devices,
  String? core, {
  int epoch = 1,
  bool pending = false,
}) => NetworkOverview.parse({
  'version': 1,
  'epoch': epoch,
  'localId': 'computer-a',
  'coreId': core,
  'pending': pending,
  'devices': devices,
});

void main() {
  final a = member('computer-a', 'darwin');
  final b = member('computer-b', 'win32');
  final c = member('computer-c', 'win32');
  final phone = member('observer', 'android', eligible: false);

  test(
    'all desktops display the supplied current role regardless of order',
    () {
      for (final current in ['computer-a', 'computer-b', 'computer-c']) {
        for (final devices in [
          [a, b, c, phone],
          [c, phone, a, b],
          [b, a, phone, c],
        ]) {
          expect(snapshot(devices, current)?.core?.id, current);
        }
      }
    },
  );

  test('successor remains displayed after the earlier member returns', () {
    expect(
      snapshot(
        [member('computer-a', 'darwin', online: false), b, c, phone],
        'computer-c',
        epoch: 2,
      )?.core?.id,
      'computer-c',
    );
    expect(
      snapshot([a, b, c, phone], 'computer-c', epoch: 2)?.core?.id,
      'computer-c',
    );
  });

  test('unknown, stale, pending, offline and observer states cannot display a core', () {
    expect(snapshot([a, b, c, phone], null)?.core, isNull);
    expect(snapshot([a, b, c, phone], 'computer-a')?.stale().core, isNull);
    expect(
      snapshot([a, b, c, phone], 'computer-a', pending: true)?.core,
      isNull,
    );
    expect(
      snapshot([
        member('computer-a', 'darwin', online: false),
        b,
        c,
        phone,
      ], 'computer-a')?.core,
      isNull,
    );
    expect(
      snapshot([a, b, c, member('observer', 'android')], 'observer')?.core,
      isNull,
    );
    expect(snapshot([a, b, c, phone], 'observer'), isNull);
    expect(snapshot([a, b, c, phone], 'unregistered'), isNull);
    expect(snapshot([a, a, b, c, phone], 'computer-a'), isNull);
  });
}
