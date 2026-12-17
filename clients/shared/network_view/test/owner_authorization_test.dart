import 'package:codas_network_view/owner_authorization.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

OwnerAuthorizationReview review({
  bool owner = true,
  bool verified = true,
  OwnerOperation operation = OwnerOperation.approve,
  bool expired = false,
}) => OwnerAuthorizationReview(
  requestId: 'fixture-request',
  deviceName: 'Fixture device',
  platform: 'win32',
  operation: operation,
  roots: const [r'C:\Users\Fixture\Desktop'],
  expiresAt: DateTime.now().add(Duration(days: expired ? -1 : 30)),
  ownerAvailable: owner,
  verifiedRequest: verified,
);

void main() {
  testWidgets('owner unavailable or unverified request cannot approve', (
    tester,
  ) async {
    for (final r in [
      review(owner: false),
      review(verified: false),
      review(expired: true),
    ]) {
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: OwnerAuthorizationPanel(
              review: r,
              onConfirm: (_, _) async => throw StateError('must not invoke'),
              onCancel: () {},
            ),
          ),
        ),
      );
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
    }
  });
  testWidgets(
    'explicit approval uses only request ID and confirmed operation',
    (tester) async {
      var calls = 0;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: OwnerAuthorizationPanel(
              review: review(),
              onConfirm: (id, op) async {
                calls++;
                expect(id, 'fixture-request');
                expect(op, OwnerOperation.approve);
                return OwnerReviewResult.approved;
              },
              onCancel: () {},
            ),
          ),
        ),
      );
      expect(calls, 0);
      expect(find.text(r'C:\Users\Fixture\Desktop'), findsOneWidget);
      await tester.tap(find.byType(FilledButton));
      await tester.pumpAndSettle();
      expect(calls, 1);
      expect(find.text('授权操作已由本机确认。'), findsOneWidget);
      expect(
        tester.widget<FilledButton>(find.byType(FilledButton)).onPressed,
        isNull,
      );
    },
  );
  testWidgets('offline target revocation does not depend on old grant expiry', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: OwnerAuthorizationPanel(
            review: review(operation: OwnerOperation.revoke, expired: true),
            onConfirm: (_, op) async {
              expect(op, OwnerOperation.revoke);
              return OwnerReviewResult.refused;
            },
            onCancel: () {},
          ),
        ),
      ),
    );
    await tester.tap(find.byType(FilledButton));
    await tester.pumpAndSettle();
    expect(find.text('授权未通过，原权限保持不变。'), findsOneWidget);
  });
}
