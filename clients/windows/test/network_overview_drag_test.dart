import 'dart:ui';

import 'package:codas_network_view/network_overview.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

NetworkDevice device(String name) => NetworkDevice(
  id: name,
  name: name,
  platform: 'win32',
  formFactor: 'desktop',
  presence: NetworkPresence.online,
  eligible: true,
);

void main() {
  for (final platform in [TargetPlatform.macOS, TargetPlatform.windows]) {
    testWidgets('$platform whole row drag reorders without a long press', (
      tester,
    ) async {
      await tester.binding.setSurfaceSize(const Size(360, 600));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final snapshot = NetworkOverview(
        devices: [
          device('Local'),
          device('First'),
          device('Second'),
          device('Third'),
        ],
        localId: 'Local',
        coreId: 'First',
        epoch: 1,
        fresh: true,
        pending: false,
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData(platform: platform),
          home: Scaffold(
            body: MediaQuery(
              data: const MediaQueryData(disableAnimations: true),
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: NetworkOverviewPanel(view: snapshot),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      expect(find.byType(SliverReorderableList), findsOneWidget);
      expect(find.byType(Scrollable), findsOneWidget);
      final first = tester.getRect(find.byKey(const ValueKey('First')));
      final second = tester.getRect(find.byKey(const ValueKey('Second')));
      // Start at an unoccupied portion of the row rather than a label/icon.
      final pointer = await tester.startGesture(
        Offset(first.left + 5, first.center.dy),
        kind: PointerDeviceKind.mouse,
      );
      for (var step = 1; step <= 12; step++) {
        final end = Offset(second.left + 5, second.center.dy + 8);
        final start = Offset(first.left + 5, first.center.dy);
        await pointer.moveTo(Offset.lerp(start, end, step / 12)!);
        await tester.pump(const Duration(milliseconds: 16));
      }
      await tester.pump(const Duration(milliseconds: 220));
      await pointer.up();
      await tester.pumpAndSettle();
      expect(
        tester.getTopLeft(find.byKey(const ValueKey('Second'))).dy,
        lessThan(tester.getTopLeft(find.byKey(const ValueKey('First'))).dy),
      );
      expect(find.byKey(const ValueKey('Local')), findsNothing);
    });
  }
}
