import 'dart:math' as math;

import 'package:flutter/material.dart';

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
      ? devices
            .where(
              (d) =>
                  d.id == coreId &&
                  d.eligible &&
                  d.presence == NetworkPresence.online &&
                  const {'darwin', 'win32', 'linux'}.contains(d.platform),
            )
            .firstOrNull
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
    this.order,
  });
  final NetworkOverview? view;
  final bool compact, showPlatform;
  final List<String>? order;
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
        vertical: widget.compact ? 5 : 10,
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
            child: Icon(d.icon, size: widget.compact ? 20 : 23, color: _ink),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  d.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(
                    fontSize: 14,
                    fontWeight: FontWeight.w700,
                    color: _ink,
                  ),
                ),
                if (widget.showPlatform || core) const SizedBox(height: 2),
                if (widget.showPlatform || core)
                  Row(
                    children: [
                      if (widget.showPlatform)
                        Flexible(
                          child: Text(
                            d.platformLabel,
                            style: const TextStyle(fontSize: 11, color: _muted),
                          ),
                        ),
                      if (core) ...[
                        if (widget.showPlatform)
                          const Text(' · ', style: TextStyle(color: _muted)),
                        const Text(
                          'Core',
                          style: TextStyle(
                            fontSize: 11,
                            fontWeight: FontWeight.w700,
                            color: _red,
                          ),
                        ),
                      ],
                    ],
                  ),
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
              SizedBox(height: widget.compact ? 3 : 12),
              Container(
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
                            localOnline:
                                known &&
                                local?.presence == NetworkPresence.online,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    const Divider(height: 1, color: Color(0xff393b36)),
                    const SizedBox(height: 10),
                    Row(
                      children: [
                        Container(
                          width: 6,
                          height: 6,
                          decoration: BoxDecoration(
                            shape: BoxShape.circle,
                            color: core != null
                                ? _red
                                : const Color(0xff777a72),
                          ),
                        ),
                        const SizedBox(width: 7),
                        const Text(
                          'Core',
                          style: TextStyle(
                            fontSize: 11,
                            color: Color(0xffbfc1ba),
                          ),
                        ),
                        const Spacer(),
                        Flexible(
                          flex: 4,
                          child: Text(
                            core?.name ??
                                (known ? 'Awaiting election' : 'Not verified'),
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 12,
                              color: Colors.white,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        if (core != null && core.id == v!.localId)
                          const Padding(
                            padding: EdgeInsets.only(left: 6),
                            child: Text(
                              '· This device',
                              style: TextStyle(
                                color: Color(0xffbfc1ba),
                                fontSize: 10,
                              ),
                            ),
                          ),
                      ],
                    ),
                  ],
                ),
              ),
              SizedBox(height: widget.compact ? 12 : 20),
              label('THIS DEVICE'),
              SizedBox(height: widget.compact ? 5 : 8),
              if (local != null)
                card([device(local)])
              else
                const Text(
                  'No verified device snapshot',
                  style: TextStyle(color: _muted, fontSize: 13),
                ),
              SizedBox(height: widget.compact ? 10 : 18),
              Row(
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
              SizedBox(height: widget.compact ? 5 : 8),
            ],
          ),
        ),
        if (others.isNotEmpty) deviceList(others),
        const SliverToBoxAdapter(child: SizedBox(height: 12)),
      ],
    );
  }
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
