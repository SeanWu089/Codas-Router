import 'package:codas_mobile/agent_desktop.dart';
import 'package:codas_mobile/core_device_info.dart';
import 'package:codas_network_view/network_overview.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'directory_panel.dart';

class PreviewModel extends AgentModel {
  PreviewModel({required this.isNew}) : super(loadLocalProfile: false) {
    paired = !isNew;
    phase = isNew ? 'off' : 'connected';
    electedRole = isNew ? null : 'candidate';
    networkView = isNew
        ? null
        : const NetworkOverview(
            localId: 'mac',
            coreId: 'wpc',
            epoch: 29,
            fresh: true,
            pending: false,
            devices: [
              NetworkDevice(
                id: 'mac',
                name: 'MacBook Air',
                platform: 'darwin',
                formFactor: 'laptop',
                presence: NetworkPresence.online,
                eligible: true,
              ),
              NetworkDevice(
                id: 'wpc',
                name: 'Work PC',
                platform: 'win32',
                formFactor: 'desktop',
                presence: NetworkPresence.online,
                eligible: true,
              ),
              NetworkDevice(
                id: 'home-pc',
                name: 'Home PC',
                platform: 'win32',
                formFactor: 'desktop',
                presence: NetworkPresence.offline,
                eligible: true,
              ),
              NetworkDevice(
                id: 'phone',
                name: 'Android',
                platform: 'android',
                formFactor: 'phone',
                presence: NetworkPresence.offline,
                eligible: false,
              ),
              NetworkDevice(
                id: 'ios-demo',
                name: 'iPhone',
                platform: 'ios',
                formFactor: 'phone',
                presence: NetworkPresence.offline,
                eligible: false,
              ),
            ],
          );
  }
  final bool isNew;
  @override
  bool get enabled => phase == 'connected';
  @override
  CoreDisplayDevice? get coreDevice =>
      connected ? const CoreDisplayDevice('Work PC', 'win32', 'desktop') : null;
  @override
  Future<void> start({
    required String origin,
    required String root,
    required String pairing,
  }) async {
    if (paired) {
      phase = 'connected';
      changed();
    }
  }

  @override
  Future<void> stop() async {
    phase = 'off';
    changed();
  }
}

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await (FontLoader('CodasLogo')..addFont(
        rootBundle.load('packages/codas_mobile/assets/brand/Roboto-Black.ttf'),
      ))
      .load();
  final isNew = Uri.base.queryParameters['device'] == 'new';
  final model = PreviewModel(isNew: isNew);
  final draft = DirectoryDraft(
    isNew ? ['~/Desktop'] : ['~/Desktop', '~/Documents/Projects'],
  );
  runApp(
    AgentDesktop(
      model: model,
      macPreview: true,
      trayChannel: const MethodChannel('codas/mac/menu'),
      initialPage: isNew ? AgentPanelPage.config : AgentPanelPage.home,
      configuration: (_) =>
          DirectorySetupPreview(draft: draft, existing: !isNew, onSave: () {}),
      workDirectories: (_) => DirectoryPanel(draft: draft),
    ),
  );
}
