import { codasEnv } from './codas-env.js';
import { readMacDevspaceRoots } from './local-devspace-roots.js';

function parsePort(value, fallback, name) {
  const raw = value ?? String(fallback);
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535`);
  }
  return port;
}

function splitRoots(value) {
  if (!value) return [];
  return String(value)
    .split("|")
    .map((item) => item.trim())
    .filter(Boolean);
}

export function loadConfig(env = process.env, {platform = process.platform, readRoots = env => readMacDevspaceRoots({env})} = {}) {
  return {
    listenHost: codasEnv(env, "LISTEN_HOST") || "127.0.0.1",
    listenPort: parsePort(codasEnv(env, "LISTEN_PORT"), 17676, "CODAS_LISTEN_PORT"),
    backendHost: codasEnv(env, "BACKEND_HOST") || "127.0.0.1",
    backendPort: parsePort(codasEnv(env, "BACKEND_PORT"), 7676, "CODAS_BACKEND_PORT"),
    backendTimeoutMs: Number.parseInt(codasEnv(env, "BACKEND_TIMEOUT_MS") || "15000", 10),
    stateDir: codasEnv(env, "STATE_DIR"),
    localDeviceId: codasEnv(env, "LOCAL_DEVICE_ID") || "local",
    localDeviceLabel: codasEnv(env, "LOCAL_DEVICE_LABEL") || "Local computer",
    localRoots: platform === 'darwin' ? readRoots(env) : splitRoots(codasEnv(env, "LOCAL_ROOTS")),
    localRootsAuthoritative: platform === 'darwin',
    peersFile: codasEnv(env, "PEERS_FILE") || null,
    allowInsecurePeers: codasEnv(env, "ALLOW_INSECURE_PEERS") === "1",
    peerProbeIntervalMs: Number.parseInt(codasEnv(env, "PEER_PROBE_INTERVAL_MS") || "10000", 10)
  };
}
