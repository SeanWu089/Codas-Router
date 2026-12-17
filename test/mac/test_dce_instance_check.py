import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('gate', ROOT / 'scripts/mac/dce-instance-check.py')
gate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gate)


class InstanceGate(unittest.TestCase):
    def setUp(self):
        self.rt = pathlib.Path('/Applications/Codas DCE Preview.app/Contents/Resources/CodasRuntime')
        node = str(self.rt / 'bin/node')
        self.jobs = {gate.LABEL: 10, 'com.codassol.router': 20}
        self.procs = {10: (1, node + ' --use-env-proxy ' + str(self.rt / 'controller.mjs') + ' serve'),
                      11: (10, node + ' --import ' + str(self.rt / 'backend-preload.mjs') + ' ' + str(self.rt / 'devspace/node_modules/@waishnav/devspace/dist/cli.js') + ' serve')}
        self.ports = {18765: [(10, '127.0.0.1:18765')], 29776: [(11, '127.0.0.1:29776')]}
        self.disabled = {gate.OLD_LABEL: 'disabled'}

    def check(self, phase='postflight'):
        return gate.evaluate(phase, self.rt, self.jobs, self.procs, self.ports, self.disabled)

    def test_one_managed_instance(self):
        self.assertTrue(self.check()['ok'])

    def test_duplicate_candidate(self):
        self.procs[12] = (1, '/usr/local/bin/node /tmp/dce-native-member.mjs')
        self.assertIn('DCE_CONTROLLER_NOT_UNIQUE', self.check()['errors'])

    def test_wrong_backend_parent_and_listener(self):
        self.procs[11] = (99, self.procs[11][1])
        self.assertIn('BACKEND_PROVENANCE_MISMATCH', self.check()['errors'])
        self.ports[18765].append((12, '*:18765'))
        self.assertIn('ROUTER_LISTENER_NOT_UNIQUE', self.check()['errors'])

    def test_orphan_backend_on_unknown_port(self):
        self.procs[12] = (1, '/usr/local/bin/node --import /tmp/old/clients/macos/runtime/backend-preload.mjs /tmp/old/node_modules/@waishnav/devspace/dist/cli.js serve')
        self.assertIn('DCE_BACKEND_NOT_UNIQUE', self.check()['errors'])

    def test_stopped_requires_no_leftover_listener(self):
        self.assertFalse(self.check('stopped')['ok'])
        self.jobs.pop(gate.LABEL)
        self.procs.clear()
        self.ports.clear()
        self.assertTrue(self.check('stopped')['ok'])

    def test_old_job_must_be_disabled(self):
        self.disabled.clear()
        self.assertIn('OLD_MEMBER_NOT_EXPLICITLY_DISABLED', self.check()['errors'])
        self.jobs[gate.OLD_LABEL] = None
        self.assertIn('UNEXPECTED_DCE_LAUNCH_JOB', self.check()['errors'])


if __name__ == '__main__':
    unittest.main()
