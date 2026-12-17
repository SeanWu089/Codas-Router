#!/usr/bin/env python3
"""Read-only Mac DCE deployment gate. Never stop or adopt a foreign process."""
import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

LABEL = 'com.codassol.dce-preview'
OLD_LABEL = 'com.codassol.dce-beta-member'
PORTS = (18765, 29776)


def evaluate(phase, runtime, jobs, processes, listeners, disabled):
    errors = []
    controller = str(runtime / 'controller.mjs')
    executable = str(runtime / 'bin/node')
    cli = str(runtime / 'devspace/node_modules/@waishnav/devspace/dist/cli.js')
    def node_process(cmd):
        return re.match(r'^(?:\S*/)?node(?:\s|$)|^/[^\n]*?/bin/node\s', cmd)

    candidates = {pid: (parent, cmd) for pid, (parent, cmd) in processes.items()
                  if node_process(cmd) and re.search(r'(?:dce-native-member\.mjs|dce-router-candidate\.mjs)(?:\s|$)|(?:/CodasRuntime/|/clients/macos/runtime/|Codas[^\n]*DCE[^\n]*/)controller\.mjs\s+serve(?:\s|$)', cmd, re.I)}
    backend_candidates = {pid for pid, (_, cmd) in processes.items()
                          if node_process(cmd) and re.search(r'(?:CodasRuntime/|clients/macos/runtime/)[^\n]*backend-preload\.mjs[^\n]*@waishnav/devspace/dist/cli\.js\s+serve(?:\s|$)', cmd, re.I)}
    other_jobs = [name for name in jobs if name != LABEL and re.search(r'codas.*dce|dce.*codas', name, re.I) and not name.startswith('application.')]
    if other_jobs:
        errors.append('UNEXPECTED_DCE_LAUNCH_JOB')
    if disabled.get(OLD_LABEL) != 'disabled':
        errors.append('OLD_MEMBER_NOT_EXPLICITLY_DISABLED')
    if phase == 'stopped':
        if LABEL in jobs or candidates or backend_candidates or any(listeners.values()):
            errors.append('OLD_INSTANCE_NOT_DRAINED')
    else:
        pid = jobs.get(LABEL)
        if not pid or pid not in processes:
            errors.append('CONTROLLER_NOT_RUNNING')
        elif (not processes[pid][1].startswith(executable + ' ') or
              not processes[pid][1].endswith(controller + ' serve')):
            errors.append('CONTROLLER_PROVENANCE_MISMATCH')
        if set(candidates) != ({pid} if pid else set()):
            errors.append('DCE_CONTROLLER_NOT_UNIQUE')
        routers, backends = (listeners.get(p, []) for p in PORTS)
        if routers != [(pid, '127.0.0.1:18765')]:
            errors.append('ROUTER_LISTENER_NOT_UNIQUE')
        if len(backends) != 1 or backends[0][1] != '127.0.0.1:29776':
            errors.append('BACKEND_LISTENER_NOT_UNIQUE')
        else:
            child = processes.get(backends[0][0])
            if not child or child[0] != pid or not child[1].startswith(executable + ' ') or not child[1].endswith(cli + ' serve'):
                errors.append('BACKEND_PROVENANCE_MISMATCH')
            if backend_candidates != {backends[0][0]}:
                errors.append('DCE_BACKEND_NOT_UNIQUE')
    return {'ok': not errors, 'phase': phase, 'controller_count': len(candidates),
            'backend_count': len(backend_candidates),
            'listener_counts': {str(p): len(listeners.get(p, [])) for p in PORTS},
            'errors': errors}


def run(argv, empty_ok=False):
    result = subprocess.run(argv, text=True, capture_output=True, timeout=10)
    if result.returncode and not (empty_ok and result.returncode == 1 and not result.stdout and not result.stderr):
        raise RuntimeError('INSPECTION_FAILED')
    return result.stdout


def inspect(phase, app):
    if sys.platform != 'darwin':
        raise RuntimeError('MAC_REQUIRED')
    jobs = {}
    for line in run(['/bin/launchctl', 'list']).splitlines()[1:]:
        fields = line.split(None, 2)
        if len(fields) == 3:
            jobs[fields[2]] = int(fields[0]) if fields[0].isdigit() else None
    disabled = dict(re.findall(r'"([^"]+)"\s*=>\s*(enabled|disabled)', run(['/bin/launchctl', 'print-disabled', 'gui/' + str(os.getuid())])))
    processes = {}
    for line in run(['/bin/ps', '-axo', 'pid,ppid,command']).splitlines():
        m = re.match(r'\s*(\d+)\s+(\d+)\s+(.*)', line)
        if m:
            processes[int(m[1])] = (int(m[2]), m[3])
    listeners = {}
    for port in PORTS:
        pid = None
        rows = []
        for line in run(['/usr/sbin/lsof', '-nP', '-a', '-iTCP:' + str(port), '-sTCP:LISTEN', '-Fpn'], empty_ok=True).splitlines():
            if line.startswith('p'):
                pid = int(line[1:])
            elif line.startswith('n') and pid is not None:
                rows.append((pid, line[1:]))
        listeners[port] = sorted(set(rows))
    return evaluate(phase, app / 'Contents/Resources/CodasRuntime', jobs, processes, listeners, disabled)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=['preflight', 'stopped', 'postflight'])
    parser.add_argument('--app', type=Path, default=Path.home() / 'Applications/Codas DCE Preview.app')
    args = parser.parse_args()
    try:
        result = inspect(args.phase, args.app)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
        result = {'ok': False, 'phase': args.phase, 'errors': ['INSPECTION_UNAVAILABLE']}
    print(json.dumps(result))
    sys.exit(0 if result['ok'] else 1)
