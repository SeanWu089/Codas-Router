import 'package:flutter/material.dart';
import 'package:codas_network_view/network_overview.dart';

void main() => runApp(const PreviewApp());

class PreviewApp extends StatelessWidget {
  const PreviewApp({super.key});

  NetworkOverview snapshot(bool localCore) {
    NetworkDevice d(
      String id,
      String name,
      String platform,
      String form,
      bool online, {
      bool eligible = true,
    }) => NetworkDevice(
      id: id,
      name: name,
      platform: platform,
      formFactor: form,
      presence: online ? NetworkPresence.online : NetworkPresence.offline,
      eligible: eligible,
    );
    return NetworkOverview(
      devices: [
        d('mac', 'MacBook Air', 'darwin', 'laptop', true),
        d('office', 'Office PC', 'win32', 'desktop', true),
        d('home', 'Home PC', 'win32', 'desktop', true),
        d('phone', 'Android', 'android', 'phone', false, eligible: false),
        d('remote', 'Remote PC', 'win32', 'desktop', false),
        d('laptop', 'Travel laptop', 'win32', 'laptop', false),
      ],
      localId: 'office',
      coreId: localCore ? 'office' : 'mac',
      epoch: 8,
      fresh: true,
      pending: false,
    );
  }

  Widget panel(bool localCore) => Container(
    width: 360,
    height: 600,
    padding: const EdgeInsets.all(20),
    decoration: BoxDecoration(
      color: const Color(0xfff6f6f2),
      borderRadius: BorderRadius.circular(22),
      border: Border.all(color: const Color(0xffd6d8cf)),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const SizedBox(
          height: 44,
          child: Row(
            children: [
              SizedBox(
                width: 48,
                child: Icon(Icons.chevron_left_rounded, size: 28),
              ),
              Flexible(
                child: Text(
                  'Your network',
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 22, fontWeight: FontWeight.w700),
                ),
              ),
              Spacer(),
              Text(
                'WINDOWS',
                style: TextStyle(fontSize: 11, color: Color(0xff81847e)),
              ),
            ],
          ),
        ),
        Expanded(
          child: NetworkOverviewPanel(
            key: ValueKey(localCore),
            view: snapshot(localCore),
          ),
        ),
      ],
    ),
  );

  @override
  Widget build(BuildContext context) => MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      useMaterial3: true,
      colorScheme: ColorScheme.fromSeed(seedColor: const Color(0xff1b1c1a)),
      scaffoldBackgroundColor: const Color(0xffe7e8e2),
    ),
    home: Scaffold(
      body: SafeArea(
        child: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(24),
            child: Wrap(
              spacing: 24,
              runSpacing: 24,
              alignment: WrapAlignment.center,
              children: [panel(true), panel(false)],
            ),
          ),
        ),
      ),
    ),
  );
}
