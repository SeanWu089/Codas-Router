import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import 'agent_desktop.dart';

// This is deliberately a disconnected UI development entrypoint. Never load
// enrollment, start a worker, or contend for the production Core.
class DevAgentModel extends AgentModel {
  DevAgentModel() : super(loadLocalProfile: false);

  @override
  Future<void> start({
    required String origin,
    required String root,
    required String pairing,
  }) async {
    error = 'DEV_PREVIEW_NO_RUNTIME';
    changed();
  }
}

void main() {
  if (!kDebugMode) throw StateError('DEBUG_ONLY');
  WidgetsFlutterBinding.ensureInitialized();
  runApp(AgentDesktop(model: DevAgentModel()));
}
