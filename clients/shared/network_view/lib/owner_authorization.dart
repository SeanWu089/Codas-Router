import 'package:flutter/material.dart';

// UI-only review projection. Native authority must authenticate the pending
// request, recheck the exact digest, obtain local user presence and sign.
// The UI never sees a key, and a callback cannot imply owner status.
enum OwnerOperation { approve, renew, revoke }

enum OwnerReviewResult { approved, refused, unavailable }

class OwnerAuthorizationReview {
  OwnerAuthorizationReview({
    required this.requestId,
    required this.deviceName,
    required this.platform,
    required this.operation,
    required List<String> roots,
    required this.expiresAt,
    required this.ownerAvailable,
    required this.verifiedRequest,
    this.legacy = false,
  }) : roots = List.unmodifiable(roots);
  final String requestId, deviceName, platform;
  final OwnerOperation operation;
  final List<String> roots;
  final DateTime expiresAt;
  final bool ownerAvailable, verifiedRequest, legacy;

  String get platformLabel => switch (platform) {
    'darwin' => 'macOS',
    'win32' => 'Windows',
    'android' => 'Android',
    _ => '未知设备',
  };
  String get operationLabel => switch (operation) {
    OwnerOperation.approve => '批准授权',
    OwnerOperation.renew => '续期授权',
    OwnerOperation.revoke => '撤销授权',
  };
}

class OwnerAuthorizationPanel extends StatefulWidget {
  const OwnerAuthorizationPanel({
    super.key,
    required this.review,
    required this.onConfirm,
    required this.onCancel,
  });
  final OwnerAuthorizationReview review;
  // Native adapter receives only the selected request ID and operation.
  // It must independently load and verify the immutable review record.
  final Future<OwnerReviewResult> Function(String, OwnerOperation) onConfirm;
  final VoidCallback onCancel;

  @override
  State<OwnerAuthorizationPanel> createState() =>
      _OwnerAuthorizationPanelState();
}

class _OwnerAuthorizationPanelState extends State<OwnerAuthorizationPanel> {
  bool busy = false;
  OwnerReviewResult? result;
  bool get canConfirm =>
      !busy &&
      result != OwnerReviewResult.approved &&
      widget.review.ownerAvailable &&
      widget.review.verifiedRequest &&
      (widget.review.operation == OwnerOperation.revoke ||
          widget.review.expiresAt.isAfter(DateTime.now()));

  Future<void> confirm() async {
    if (!canConfirm) return;
    final review = widget.review;
    setState(() {
      busy = true;
      result = null;
    });
    OwnerReviewResult outcome;
    try {
      outcome = await widget.onConfirm(review.requestId, review.operation);
    } catch (_) {
      outcome = OwnerReviewResult.unavailable;
    }
    if (!mounted) return;
    setState(() {
      busy = false;
      if (widget.review.requestId == review.requestId &&
          widget.review.operation == review.operation)
        result = outcome;
    });
  }

  @override
  void didUpdateWidget(covariant OwnerAuthorizationPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.review.requestId != oldWidget.review.requestId ||
        widget.review.operation != oldWidget.review.operation)
      result = null;
  }

  @override
  Widget build(BuildContext context) {
    final r = widget.review;
    final theme = Theme.of(context);
    final expires = r.expiresAt.toLocal();
    final message = switch (result) {
      OwnerReviewResult.approved => '授权操作已由本机确认。',
      OwnerReviewResult.refused => '授权未通过，原权限保持不变。',
      OwnerReviewResult.unavailable => '授权暂不可用，原权限保持不变。',
      null =>
        !r.ownerAvailable
            ? '此设备没有可用的 Owner 安全签名身份。'
            : !r.verifiedRequest
            ? '尚未验证授权申请。'
            : null,
    };
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(20),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(r.operationLabel, style: theme.textTheme.titleMedium),
            const SizedBox(height: 16),
            Text(r.deviceName, style: theme.textTheme.titleSmall),
            Text(r.platformLabel, style: theme.textTheme.bodySmall),
            const Divider(height: 28),
            Text(
              r.operation == OwnerOperation.revoke ? '撤销范围' : '工作目录',
              style: theme.textTheme.labelMedium,
            ),
            if (r.roots.isEmpty) const Text('全部已授予的工作目录'),
            for (final root in r.roots)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: SelectableText(root, style: theme.textTheme.bodyMedium),
              ),
            const SizedBox(height: 12),
            if (r.operation != OwnerOperation.revoke) ...[
              Text(
                '有效期至 ${expires.year}-${expires.month.toString().padLeft(2, '0')}-${expires.day.toString().padLeft(2, '0')} '
                '${expires.hour.toString().padLeft(2, '0')}:${expires.minute.toString().padLeft(2, '0')}',
              ),
              const SizedBox(height: 12),
              const Text('读取、修改文件、执行命令及命令会话。命令使用目标设备的本地账户权限。'),
            ],
            if (r.legacy)
              const Padding(
                padding: EdgeInsets.only(top: 8),
                child: Text('旧版授权不能远程即时撤销；停止目标设备访问可禁用执行。'),
              ),
            if (message != null)
              Padding(
                padding: const EdgeInsets.only(top: 12),
                child: Text(message, style: theme.textTheme.bodySmall),
              ),
            const SizedBox(height: 16),
            Wrap(
              alignment: WrapAlignment.end,
              spacing: 8,
              runSpacing: 8,
              children: [
                TextButton(
                  onPressed: busy ? null : widget.onCancel,
                  child: const Text('取消'),
                ),
                FilledButton(
                  onPressed: canConfirm ? confirm : null,
                  child: Text(busy ? '确认中…' : r.operationLabel),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
