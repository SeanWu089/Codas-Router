import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter/semantics.dart';

// Display-only data. Never use a view snapshot for election or admission.
enum NetworkPresence { online, offline, unknown }

class NetworkDevice {
  const NetworkDevice({
    required this.id,
    required this.name,
    required this.platform,
    required this.formFactor,
    required this.presence,
    required this.eligible,
  });
  final String id, name, platform, formFactor;
  final NetworkPresence presence;
  final bool eligible;
  IconData get icon => switch (formFactor) {
    'phone' => Icons.smartphone_rounded,
    'tablet' => Icons.tablet_mac_rounded,
    'laptop' => Icons.laptop_mac_rounded,
    _ => Icons.desktop_windows_rounded,
  };
  String get platformLabel => switch (platform) {
    'darwin' => 'macOS',
    'win32' => 'Windows',
    'android' => 'Android',
    'ios' => 'iOS',
    'linux' => 'Linux',
    _ => 'Device',
  };
}

class _PhoneSilhouette extends CustomPainter {
  const _PhoneSilhouette({required this.isIPhone, required this.color});
  final bool isIPhone;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.translate(size.width / 2, size.height / 2);
    canvas.scale(math.min(size.width, size.height) / 64);
    canvas.translate(-32, -32);
    final outline = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = 4.6
      ..strokeCap = StrokeCap.round;
    final fill = Paint()..color = color;
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        const Rect.fromLTWH(17, 6, 30, 52),
        Radius.circular(isIPhone ? 8 : 4),
      ),
      outline,
    );
    if (isIPhone) {
      canvas.drawRRect(
        RRect.fromRectAndRadius(
          const Rect.fromLTWH(26, 11, 12, 4.5),
          const Radius.circular(2),
        ),
        fill,
      );
      outline.strokeWidth = 3.0;
      canvas.drawLine(const Offset(26, 52), const Offset(38, 52), outline);
    } else {
      canvas.drawCircle(const Offset(32, 13), 2.6, fill);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _PhoneSilhouette oldDelegate) =>
      isIPhone != oldDelegate.isIPhone || color != oldDelegate.color;
}

class NetworkOverview {
  const NetworkOverview({
    required this.devices,
    required this.localId,
    required this.coreId,
    required this.epoch,
    required this.fresh,
    required this.pending,
  });
  final List<NetworkDevice> devices;
  final String localId;
  final String? coreId;
  final int epoch;
  final bool fresh, pending;
  NetworkDevice? get core => fresh && !pending
      ? devices.where((d) => d.id == coreId).firstOrNull
      : null;
  NetworkDevice? get local => devices.where((d) => d.id == localId).firstOrNull;
  int get online =>
      devices.where((d) => d.presence == NetworkPresence.online).length;
  NetworkOverview stale() => NetworkOverview(
    devices: devices,
    localId: localId,
    coreId: null,
    epoch: epoch,
    fresh: false,
    pending: pending,
  );

  static NetworkOverview? parse(Object? raw) {
    if (raw is! Map ||
        raw['version'] != 1 ||
        raw['epoch'] is! int ||
        (raw['epoch'] as int) < 0 ||
        raw['localId'] is! String ||
        raw['devices'] is! List ||
        raw['pending'] is! bool)
      return null;
    final rows = raw['devices'] as List;
    if (rows.isEmpty || rows.length > 500) return null;
    final devices = <NetworkDevice>[], ids = <String>{};
    for (final d in rows) {
      if (d is! Map ||
          d['id'] is! String ||
          (d['id'] as String).isEmpty ||
          !ids.add(d['id'] as String) ||
          d['name'] is! String ||
          (d['name'] as String).trim().isEmpty ||
          (d['name'] as String).length > 128 ||
          d['platform'] is! String ||
          d['formFactor'] is! String ||
          d['eligible'] is! bool)
        return null;
      final presence = switch (d['presence']) {
        'online' => NetworkPresence.online,
        'offline' => NetworkPresence.offline,
        'unknown' => NetworkPresence.unknown,
        _ => null,
      };
      if (presence == null) return null;
      devices.add(
        NetworkDevice(
          id: d['id'] as String,
          name: d['name'] as String,
          platform: d['platform'] as String,
          formFactor: d['formFactor'] as String,
          presence: presence,
          eligible: d['eligible'] as bool,
        ),
      );
    }
    final local = raw['localId'] as String, core = raw['coreId'];
    if (!ids.contains(local) ||
        (core != null &&
            (core is! String ||
                !ids.contains(core) ||
                !devices.any((d) => d.id == core && d.eligible))))
      return null;
    return NetworkOverview(
      devices: List.unmodifiable(devices),
      localId: local,
      coreId: core as String?,
      epoch: raw['epoch'] as int,
      fresh: true,
      pending: raw['pending'] as bool,
    );
  }
}

const _ink = Color(0xff1b1c1a),
    _muted = Color(0xff747870),
    _red = Color(0xffd9342b),
    _green = Color(0xff28b95c),
    _line = Color(0xffe3e4de),
    _paper = Color(0xfff6f6f2);

class NetworkOverviewPanel extends StatefulWidget {
  const NetworkOverviewPanel({
    super.key,
    required this.view,
    this.compact = false,
    this.showPlatform = true,
    this.spaciousMac = false,
    this.onBack,
    this.swipeBack = false,
    this.order,
    this.onOrderChanged,
  });
  final NetworkOverview? view;
  final bool compact, showPlatform, spaciousMac, swipeBack;
  final List<String>? order;
  final VoidCallback? onOrderChanged, onBack;
  @override
  State<NetworkOverviewPanel> createState() => _NetworkOverviewPanelState();
}

class _NetworkOverviewPanelState extends State<NetworkOverviewPanel> {
  NetworkOverview? get view => widget.view;
  final List<String> _localOrder = [];
  List<String> get _order => widget.order ?? _localOrder;

  List<NetworkDevice> orderedOthers(NetworkOverview? v) {
    final rows =
        v?.devices.where((d) => d.id != v.localId).toList() ??
        <NetworkDevice>[];
    final byId = {for (final row in rows) row.id: row};
    return [
      for (final id in _order)
        if (byId.containsKey(id)) byId.remove(id)!,
      ...byId.values,
    ];
  }

  void reorder(List<NetworkDevice> rows, int from, int to) {
    final ids = rows.map((d) => d.id).toList();
    if (from == to ||
        from < 0 ||
        from >= ids.length ||
        to < 0 ||
        to >= ids.length)
      return;
    ids.insert(to, ids.removeAt(from));
    setState(() {
      _order
        ..clear()
        ..addAll(ids);
    });
    widget.onOrderChanged?.call();
  }

  Widget deviceList(List<NetworkDevice> rows) => DecoratedSliver(
    decoration: BoxDecoration(
      color: Colors.white,
      borderRadius: BorderRadius.circular(17),
      border: Border.all(color: _line),
    ),
    sliver: SliverReorderableList(
      autoScrollerVelocityScalar: 35,
      itemCount: rows.length,
      findChildIndexCallback: (key) {
        final i = rows.indexWhere((d) => ValueKey(d.id) == key);
        return i < 0 ? null : i;
      },
      onReorderItem: (from, to) => reorder(rows, from, to),
      proxyDecorator: (child, index, animation) => Material(
        color: Colors.white,
        elevation: 3,
        borderRadius: BorderRadius.circular(10),
        child: child,
      ),
      itemBuilder: (context, index) {
        final d = rows[index];
        final row = ColoredBox(
          color: Colors.transparent,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (index > 0)
                const Divider(
                  height: 1,
                  indent: 13,
                  endIndent: 13,
                  color: _line,
                ),
              device(d),
            ],
          ),
        );
        final touch =
            Theme.of(context).platform == TargetPlatform.android ||
            Theme.of(context).platform == TargetPlatform.iOS;
        return KeyedSubtree(
          key: ValueKey(d.id),
          child: touch
              ? ReorderableDelayedDragStartListener(index: index, child: row)
              : MouseRegion(
                  cursor: SystemMouseCursors.grab,
                  child: ReorderableDragStartListener(index: index, child: row),
                ),
        );
      },
    ),
  );

  Widget label(String value) => Text(
    value,
    style: const TextStyle(
      fontSize: 10,
      color: _muted,
      fontWeight: FontWeight.w700,
      letterSpacing: 1.5,
    ),
  );

  Widget card(List<Widget> children) => Container(
    decoration: BoxDecoration(
      color: Colors.white,
      borderRadius: BorderRadius.circular(17),
      border: Border.all(color: _line),
    ),
    child: Column(
      children: [
        for (var i = 0; i < children.length; i++) ...[
          if (i > 0)
            const Divider(height: 1, indent: 13, endIndent: 13, color: _line),
          children[i],
        ],
      ],
    ),
  );

  Widget device(NetworkDevice d) {
    final core = view?.core?.id == d.id;
    final p = view?.fresh == true ? d.presence : NetworkPresence.unknown;
    final color = switch (p) {
      NetworkPresence.online => _green,
      NetworkPresence.offline => const Color(0xff95978f),
      NetworkPresence.unknown => const Color(0xffc0a05b),
    };
    final state = switch (p) {
      NetworkPresence.online => 'Online',
      NetworkPresence.offline => 'Offline',
      NetworkPresence.unknown => 'Unknown',
    };
    return Padding(
      padding: EdgeInsets.symmetric(
        horizontal: 12,
        vertical: widget.spaciousMac ? 8 : (widget.compact ? 5 : 10),
      ),
      child: Row(
        children: [
          Container(
            width: widget.compact ? 32 : 37,
            height: widget.compact ? 32 : 37,
            decoration: BoxDecoration(
              color: _paper,
              borderRadius: BorderRadius.circular(10),
            ),
            child:
                d.formFactor == 'phone' &&
                    (d.platform == 'ios' || d.platform == 'android')
                ? Center(
                    child: CustomPaint(
                      size: Size.square(widget.compact ? 25 : 28),
                      painter: _PhoneSilhouette(
                        isIPhone: d.platform == 'ios',
                        color: _ink,
                      ),
                    ),
                  )
                : Icon(d.icon, size: widget.compact ? 20 : 23, color: _ink),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Flexible(
                      child: Text(
                        d.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(
                          fontSize: 14,
                          fontWeight: FontWeight.w700,
                          color: _ink,
                        ),
                      ),
                    ),
                    if (core) ...[
                      const SizedBox(width: 7),
                      const Text(
                        'CORE',
                        style: TextStyle(
                          fontSize: 8,
                          fontWeight: FontWeight.w600,
                          letterSpacing: 0.8,
                          color: _red,
                        ),
                      ),
                    ],
                  ],
                ),
                if (widget.showPlatform) ...[
                  const SizedBox(height: 2),
                  Text(
                    d.platformLabel,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(fontSize: 11, color: _muted),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(width: 6),
          Container(
            width: 6,
            height: 6,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
          const SizedBox(width: 6),
          Text(state, style: const TextStyle(fontSize: 11, color: _muted)),
        ],
      ),
    );
  }

  Widget statusCard(
    NetworkOverview? v,
    NetworkDevice? core,
    NetworkDevice? local,
    bool known,
  ) => Container(
    key: const ValueKey("network-status-card"),
    padding: EdgeInsets.fromLTRB(
      14,
      widget.compact ? 10 : 13,
      14,
      widget.compact ? 10 : 13,
    ),
    decoration: BoxDecoration(
      color: _ink,
      borderRadius: BorderRadius.circular(18),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  const Text(
                    'NETWORK STATUS',
                    style: TextStyle(
                      color: Color(0xffa3a59e),
                      fontSize: 10,
                      fontWeight: FontWeight.w700,
                      letterSpacing: 1.4,
                    ),
                  ),
                  const SizedBox(height: 7),
                  Text.rich(
                    TextSpan(
                      children: [
                        TextSpan(
                          text: known ? '${v!.online}' : '—',
                          style: const TextStyle(
                            fontSize: 36,
                            color: Colors.white,
                            fontWeight: FontWeight.w600,
                            letterSpacing: -1.5,
                          ),
                        ),
                        if (known)
                          TextSpan(
                            text: ' / ${v!.devices.length}',
                            style: const TextStyle(
                              fontSize: 21,
                              color: Color(0xffa3a59e),
                              fontWeight: FontWeight.w400,
                            ),
                          ),
                      ],
                    ),
                  ),
                  Text(
                    !known
                        ? 'Status unavailable'
                        : core == null
                        ? 'Recovering'
                        : v!.online == v.devices.length
                        ? 'All connected'
                        : 'Partial connection',
                    style: const TextStyle(
                      color: Color(0xffbfc1ba),
                      fontSize: 12,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 8),
            SizedBox(
              width: widget.compact ? 92 : 112,
              height: widget.compact ? 75 : 92,
              child: _NetworkTriangleMotion(
                active: core != null,
                localCore: core != null && core.id == v!.localId,
                localOnline: known && local?.presence == NetworkPresence.online,
              ),
            ),
          ],
        ),
      ],
    ),
  );

  @override
  Widget build(BuildContext context) {
    final v = view, core = v?.core;
    final known = v?.fresh == true;
    final local = v?.local;
    final others = orderedOthers(v);
    // One viewport owns both scrolling and drag auto-scroll. Avoid nested
    // shrink-wrapped reorderable scrollables competing for trackpad gestures.
    return CustomScrollView(
      slivers: [
        SliverToBoxAdapter(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              SizedBox(
                height: widget.spaciousMac ? 12 : (widget.compact ? 3 : 12),
              ),
              if (widget.onBack != null)
                _RevealBackStatus(
                  onBack: widget.onBack!,
                  swipeBack: widget.swipeBack,
                  child: statusCard(v, core, local, known),
                )
              else
                statusCard(v, core, local, known),
              SizedBox(height: widget.compact ? 12 : 20),
              if (widget.spaciousMac)
                SizedBox(
                  height: 22,
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: label('THIS DEVICE'),
                  ),
                )
              else
                label('THIS DEVICE'),
              SizedBox(
                height: widget.spaciousMac ? 8 : (widget.compact ? 5 : 8),
              ),
              if (local != null)
                card([device(local)])
              else
                const Text(
                  'No verified device snapshot',
                  style: TextStyle(color: _muted, fontSize: 13),
                ),
              SizedBox(
                height: widget.spaciousMac ? 12 : (widget.compact ? 10 : 18),
              ),
              SizedBox(
                height: widget.spaciousMac ? 22 : null,
                child: Row(
                  children: [
                    label('OTHER DEVICES'),
                    const Spacer(),
                    if (v != null)
                      Text(
                        '${others.length}'.padLeft(2, '0'),
                        style: const TextStyle(
                          color: _muted,
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                  ],
                ),
              ),
              SizedBox(
                height: widget.spaciousMac ? 8 : (widget.compact ? 5 : 8),
              ),
            ],
          ),
        ),
        if (others.isNotEmpty) deviceList(others),
        const SliverToBoxAdapter(child: SizedBox(height: 12)),
      ],
    );
  }
}

// The hover hit region stays in place while the status card translates.
class _RevealBackStatus extends StatefulWidget {
  const _RevealBackStatus({
    required this.onBack,
    required this.child,
    this.swipeBack = false,
  });
  final bool swipeBack;
  final VoidCallback onBack;
  final Widget child;
  @override
  State<_RevealBackStatus> createState() => _RevealBackStatusState();
}

class _RevealBackStatusState extends State<_RevealBackStatus> {
  static const double buttonWidth = 44, gap = 14;
  bool hovered = false, keyboardFocused = false, tapped = false;
  double? dragOffset;
  static const double revealWidth = buttonWidth + gap;
  bool get revealed => hovered || keyboardFocused || tapped;
  double get translation => dragOffset ?? (revealed ? revealWidth : 0);
  void startDrag(DragStartDetails _) {
    setState(() => dragOffset = translation);
  }

  void updateDrag(DragUpdateDetails details) {
    setState(
      () =>
          dragOffset = (translation + details.delta.dx).clamp(0.0, revealWidth),
    );
  }

  void endDrag(DragEndDetails details) {
    final velocity = details.primaryVelocity ?? 0;
    setState(() {
      tapped =
          velocity > 120 ||
          (velocity >= -120 && translation >= revealWidth / 2);
      dragOffset = null;
    });
  }

  void cancelDrag() => setState(() => dragOffset = null);
  void updateHover(double x, double width) {
    final next = x <= width / 3 + (revealed ? buttonWidth + gap : 0);
    if (hovered != next || tapped)
      setState(() {
        hovered = next;
        tapped = false;
      });
  }

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final width = constraints.maxWidth;
      final duration = MediaQuery.disableAnimationsOf(context)
          ? Duration.zero
          : const Duration(milliseconds: 200);
      return Focus(
        onFocusChange: (value) {
          if (keyboardFocused != value) setState(() => keyboardFocused = value);
        },
        onKeyEvent: (node, event) {
          if (event is KeyDownEvent &&
              (event.logicalKey == LogicalKeyboardKey.escape ||
                  event.logicalKey == LogicalKeyboardKey.enter)) {
            widget.onBack();
            return KeyEventResult.handled;
          }
          return KeyEventResult.ignored;
        },
        child: MouseRegion(
          key: const ValueKey('network-status-hover-region'),
          onEnter: widget.swipeBack
              ? null
              : (event) => updateHover(event.localPosition.dx, width),
          onHover: widget.swipeBack
              ? null
              : (event) => updateHover(event.localPosition.dx, width),
          onExit: widget.swipeBack
              ? null
              : (_) {
                  if (hovered || tapped)
                    setState(() {
                      hovered = false;
                      tapped = false;
                    });
                },
          child: ClipRect(
            child: Stack(
              clipBehavior: Clip.hardEdge,
              children: [
                Positioned(
                  left: 0,
                  top: 0,
                  bottom: 0,
                  width: buttonWidth,
                  child: IgnorePointer(
                    ignoring: !revealed,
                    child: ExcludeFocus(
                      excluding: !revealed,
                      child: ExcludeSemantics(
                        excluding: !revealed,
                        child: Material(
                          color: const Color(0xffe5e5df),
                          borderRadius: BorderRadius.circular(14),
                          child: InkWell(
                            key: const ValueKey('network-back-reveal'),
                            borderRadius: BorderRadius.circular(14),
                            onTap: widget.onBack,
                            child: Semantics(
                              label: '返回',
                              child: const Center(
                                child: Icon(
                                  Icons.chevron_left_rounded,
                                  size: 25,
                                  color: Color(0xff252621),
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                AnimatedSlide(
                  offset: Offset(translation / width, 0),
                  duration: dragOffset != null ? Duration.zero : duration,
                  curve: Curves.easeInOutCubic,
                  child: GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onHorizontalDragStart: widget.swipeBack ? startDrag : null,
                    onHorizontalDragUpdate: widget.swipeBack
                        ? updateDrag
                        : null,
                    onHorizontalDragEnd: widget.swipeBack ? endDrag : null,
                    onHorizontalDragCancel: widget.swipeBack
                        ? cancelDrag
                        : null,
                    onTapUp: widget.swipeBack
                        ? null
                        : (details) {
                            if (!revealed &&
                                details.localPosition.dx <= width / 3) {
                              setState(() => tapped = true);
                            }
                          },
                    child: widget.swipeBack
                        ? Semantics(
                            customSemanticsActions: {
                              CustomSemanticsAction(label: '显示返回按钮'): () =>
                                  setState(() => tapped = true),
                            },
                            child: widget.child,
                          )
                        : widget.child,
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    },
  );
}

// Preserve the original nine-dot geometry. The top corner is always the
// local device; red identifies Core and motion identifies the local device.
class _NetworkTriangleMotion extends StatefulWidget {
  const _NetworkTriangleMotion({
    required this.active,
    required this.localCore,
    required this.localOnline,
  });
  final bool active, localCore, localOnline;
  @override
  State<_NetworkTriangleMotion> createState() => _NetworkTriangleMotionState();
}

class _NetworkTriangleMotionState extends State<_NetworkTriangleMotion>
    with SingleTickerProviderStateMixin {
  late final AnimationController motion = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1600),
  );
  bool reduceMotion = false;
  void syncMotion() {
    if (widget.localOnline && !reduceMotion) {
      if (!motion.isAnimating) motion.repeat();
    } else {
      motion.stop();
      motion.value = 0;
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    reduceMotion = MediaQuery.disableAnimationsOf(context);
    syncMotion();
  }

  @override
  void didUpdateWidget(covariant _NetworkTriangleMotion oldWidget) {
    super.didUpdateWidget(oldWidget);
    syncMotion();
  }

  @override
  void dispose() {
    motion.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => CustomPaint(
    painter: _NetworkTriangle(
      active: widget.active,
      localCore: widget.localCore,
      motion: motion,
      animate: widget.localOnline && !reduceMotion,
    ),
  );
}

class _NetworkTriangle extends CustomPainter {
  _NetworkTriangle({
    required this.active,
    required this.localCore,
    required this.motion,
    required this.animate,
  }) : super(repaint: motion);
  final bool active, localCore, animate;
  final Animation<double> motion;
  @override
  void paint(Canvas canvas, Size size) {
    final scale = math.min(size.width / 120, size.height / 100);
    canvas.save();
    canvas.translate(
      (size.width - 120 * scale) / 2,
      (size.height - 100 * scale) / 2,
    );
    canvas.scale(scale);
    const points = [
      (60.0, 20.0, 8.0),
      (20.0, 80.0, 8.0),
      (100.0, 80.0, 8.0),
      (47.0, 40.0, 3.0),
      (34.0, 60.0, 3.0),
      (46.0, 80.0, 3.0),
      (73.0, 80.0, 3.0),
      (73.0, 40.0, 3.0),
      (86.0, 60.0, 3.0),
    ];
    final coreIndex = localCore ? 0 : 2;
    final pulse = animate
        ? math.pow(math.sin(math.pi * motion.value), 2).toDouble()
        : 0.0;
    for (final (i, point) in points.indexed) {
      final (x, y, r) = point;
      final color = active && i == coreIndex
          ? _red
          : i < 3
          ? const Color(0xfff6f6f2)
          : const Color(0xff51534e);
      // A restrained breathing beat keeps the original triangle stationary.
      final radius = i == 0 ? r * (1 + .22 * pulse) : r;
      canvas.drawCircle(Offset(x, y), radius, Paint()..color = color);
    }
    if (active) {
      final (x, y, _) = points[coreIndex];
      canvas.drawCircle(
        Offset(x, y),
        localCore ? 12 + 3 * pulse : 14,
        Paint()
          ..color = _red
          ..style = PaintingStyle.stroke
          ..strokeWidth = 1,
      );
    }
    if (animate && !localCore) {
      canvas.drawCircle(
        const Offset(60, 20),
        10 + 4 * pulse,
        Paint()
          ..color = const Color(0xfff6f6f2).withValues(alpha: .40 * (1 - pulse))
          ..style = PaintingStyle.stroke
          ..strokeWidth = .8,
      );
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _NetworkTriangle oldDelegate) =>
      oldDelegate.active != active ||
      oldDelegate.localCore != localCore ||
      oldDelegate.animate != animate ||
      oldDelegate.motion != motion;
}
