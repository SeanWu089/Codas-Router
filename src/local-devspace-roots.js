import { codasEnv } from './codas-env.js';
import { existsSync, globSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

// Keep the package search order aligned with the macOS DevSpace launcher.
function findDevspacePackage(env, home) {
  const installed = pattern => globSync(pattern, {cwd: home}).sort().map(p => path.join(home, p));
  const candidates = codasEnv(env, "DEVSPACE_PACKAGE") ? [codasEnv(env, "DEVSPACE_PACKAGE")] : [
    path.join(home, '.local/npm-global/lib/node_modules/@waishnav/devspace'),
    path.join(home, '.npm-global/lib/node_modules/@waishnav/devspace'),
    ...installed('.local/share/fnm/node-versions/*/installation/lib/node_modules/@waishnav/devspace'),
    ...installed('.nvm/versions/node/*/lib/node_modules/@waishnav/devspace'),
    ...installed('.volta/tools/image/node/*/lib/node_modules/@waishnav/devspace'),
    '/opt/homebrew/lib/node_modules/@waishnav/devspace',
    '/usr/local/lib/node_modules/@waishnav/devspace'
  ];
  return candidates.find(p => {
    try { return existsSync(path.join(p, 'dist/cli.js')) && JSON.parse(readFileSync(path.join(p, 'package.json'), 'utf8')).name === '@waishnav/devspace'; }
    catch { return false; }
  });
}

function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.resolve(home, value.slice(2));
  return value;
}

// Read only the workspace config, never auth.json or the legacy migration API.
// Missing or ambiguous roots must not be advertised as the entire home folder.
export function readMacDevspaceRoots({env = process.env, home = os.homedir(), parseConfig} = {}) {
  try {
    if (!parseConfig) {
      const pkg = findDevspacePackage(env, home);
      if (!pkg) return [];
      const {parse} = createRequire(path.join(pkg, 'package.json'))('jsonc-parser');
      parseConfig = source => {
        const errors = [];
        const result = parse(source, errors, {allowTrailingComma: true});
        if (errors.length) throw new Error('Invalid DevSpace JSONC');
        return result;
      };
    }
    const dir = expandHome(env.DEVSPACE_CONFIG_DIR ?? path.join(home, '.devspace'), home);
    if (!path.isAbsolute(dir)) return [];
    const stored = parseConfig(readFileSync(path.join(dir, 'config.jsonc'), 'utf8'));
    const roots = stored?.workspaces?.allowedRoots;
    if (!Array.isArray(roots) || !roots.length) return [];
    if (roots.some(root => typeof root !== 'string' || !root.trim() || !path.isAbsolute(expandHome(root.trim(), home)))) return [];
    return [...new Set(roots.map(root => path.resolve(expandHome(root.trim(), home))))];
  } catch {
    return [];
  }
}
