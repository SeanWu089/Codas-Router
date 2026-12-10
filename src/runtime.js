import os from "node:os";
import path from "node:path";
import { AgentHub } from "./agent-hub.js";
import { NetworkPresence } from "./network-presence.js";
import { DeviceRegistry } from "./device-registry.js";
import { DeviceCatalog } from "./device-catalog.js";
import { defaultStateDir, RouterPrivateState } from "./private-state.js";
import { RoutingPolicy } from "./routing-policy.js";
import { WorkspaceBindingStore } from "./workspace-bindings.js";
import { PeerMesh } from "./peer-mesh.js";
import { createRouterPeerOAuth } from "./router-peer-oauth.js";
import { localHardwareFormFactor } from "./core-device-info.js";

export async function createRouterRuntime(config, {
  clock = () => Date.now(),
  heartbeatTtlMs = 30_000
} = {}) {
  const stateDir = config.stateDir || defaultStateDir();
  if(config.membershipReplication && (!config.membershipOnly || !config.networkAuthority))throw new Error("Replication requires witness-fenced membership-only mode");
  const privateState = new RouterPrivateState({ stateDir,membershipReplication:config.membershipReplication });
  await privateState.init({ allowCreate: !config.membershipOnly,allowWitnessNetwork:Boolean(config.networkAuthority) });
  const network = privateState.network;
  if (config.membershipOnly && !network) throw new Error("Membership-only service requires an explicit Core");
  if(privateState.witnessRequired && (!config.membershipOnly || privateState.handoffFrozen ||
      JSON.stringify(config.networkAuthority?.network)!==JSON.stringify(network) ||
      typeof config.networkAuthority?.authorizeRequest!=="function" ||
      typeof config.networkAuthority?.isLocallyValid!=="function" ||
      await config.networkAuthority.authorizeRequest()!==true)) {
    throw new Error("Witness-fenced Core activation refused");
  }
  if(config.networkAuthority && !privateState.witnessRequired) throw new Error("Witness authority requires explicit fenced network state");

  if (network && config.localDeviceId && config.localDeviceId !== "local" &&
      config.localDeviceId !== network.coreNodeId) throw new Error("Core identity conflicts with persisted network");
  if (network && !["127.0.0.1", "::1", "localhost"].includes(config.listenHost)) {
    throw new Error("Explicit network requires a loopback Router behind authenticated HTTPS ingress");
  }
  if (network && !config.membershipOnly && (!Array.isArray(config.localRoots) || !config.localRoots.length ||
      !config.localRoots.every(root => typeof root === "string" && root.trim()))) {
    throw new Error("Explicit network requires owner-configured local roots");
  }
  const localDeviceId = network?.coreNodeId || config.localDeviceId || "local";

  const devices = new DeviceRegistry({ clock, heartbeatTtlMs });
  const catalog = await new DeviceCatalog({
    stateDir,
    origin: localDeviceId
  }).load();
  await catalog.observe({
    id: localDeviceId,
    installationId: privateState.installationId,
    defaultName: config.localDeviceLabel || os.hostname(),
    platform: process.platform,
    kind: "router"
  });
  for (const agent of privateState.listAgents()) {
    await catalog.observe({
      id: agent.id,
      defaultName: agent.label,
      platform: agent.platform,
      kind: "agent"
    });
  }
  devices.register({
    id: localDeviceId,
    label: config.localDeviceLabel || os.hostname(),
    platform: process.platform,
    presence: "static",
    roots: config.membershipOnly ? [] : config.localRootsAuthoritative ? (config.localRoots ?? []) :
      config.localRoots?.length ? config.localRoots : [os.homedir()],
    transport: {
      type: "local-http",
      host: config.backendHost,
      port: config.backendPort
    },
    capabilities: config.membershipOnly ? [] : ["devspace-http"]
  });

  const bindings = new WorkspaceBindingStore({
    filePath: path.join(stateDir, "bindings.json"),
    clock
  });
  await bindings.load();

  const runtime = {
    stateDir,
    localFormFactor: await localHardwareFormFactor(),
    membershipOnly: config.membershipOnly === true,
    networkAuthority: config.networkAuthority ?? null,
    privateState,
    catalog,
    devices,
    bindings,
    routing: new RoutingPolicy({ devices, bindings }),
    agentHub: new AgentHub(),
    networkPresence: network ? new NetworkPresence() : null,
    localDeviceId,
    peerOAuth: await createRouterPeerOAuth(config, stateDir)
  };
  // Finish fail-closed revocation recovery before accepting any new requests.
  for (const id of privateState.revokedAgentIds()) {
    runtime.agentHub.revokeDevice(id);
    await bindings.revokeDevice(id);
  }
  runtime.peerMesh = await PeerMesh.load(runtime, network ? { ...config, outboundOnly: true } : config);
  for (const peer of runtime.peerMesh.peers.values()) {
    await catalog.observe({
      id: peer.id,
      defaultName: peer.label,
      // Peer configuration is a hint; platform becomes authoritative only
      // after authenticating the peer's own /peer/info response.
      platform: "unknown",
      kind: "router"
    });
  }
  return runtime;
}

