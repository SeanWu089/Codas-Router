/** Router-local MCP metadata and discovery. Never includes credentials or peer URLs. */
import { peerConnectivity } from "./peer-diagnostics.js";
import { DCE_WORKSPACE_PROFILE, workspaceLiteTools } from "./dce-workspace-tools.js";
export const CODAS_DEVICE_TOOL = "codas_list_devices";
// Existing connectors may retain the old name until their catalog is refreshed.
export const isDeviceListTool = name => name === CODAS_DEVICE_TOOL;
const DEVICE_TOOL = {
  name: CODAS_DEVICE_TOOL,
  description: "Discover the user's registered Codas devices and their current routing readiness. DCE includes network members without execution routes. Presence and Core eligibility do not grant workspace access. Use this before choosing a computer when the user has not specified one; ask the user when more than one candidate fits. Workspace operations still require target authorization.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
};

// Explicit, read-only DCE acceptance surface. Do not advertise backend
// mutation tools when the isolated Router policy would reject them.
export const DCE_STATUS_TOOL = 'codas_dce_status';
export function dceAcceptanceTools(profile,options) {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  const tools = [
    { name: DCE_STATUS_TOOL, description: 'Read a fresh DCE Core receipt. Distinct from the legacy Codas device directory.', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: readOnly },
    DEVICE_TOOL,
    { name: 'open_workspace', description: 'Open only the disposable DCE acceptance fixture returned by device discovery.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, mode: { type: 'string', enum: ['checkout'] }, device_id: { type: 'string' } }, required: ['path'], additionalProperties: false }, annotations: readOnly },
    { name: 'read', description: 'Read marker.txt in the currently authorized DCE acceptance fixture workspace.', inputSchema: { type: 'object', properties: { workspace_id: { type: 'string' }, path: { type: 'string', enum: ['marker.txt'] } }, required: ['workspace_id', 'path'], additionalProperties: false }, annotations: readOnly }
  ];
  // Explicit per-tool auth metadata; the public catalog contains no device
  // names, roots, credentials, grant state, or dynamically discovered data.
  const catalog=profile===DCE_WORKSPACE_PROFILE?[...tools.slice(0,2),...workspaceLiteTools(options)]:tools;
  return catalog.map(tool=>({...tool,securitySchemes:[{type:'oauth2',scopes:['mcp:invoke']}],_meta:{securitySchemes:[{type:'oauth2',scopes:['mcp:invoke']}]}}));
}

export function addRouterTools(message) {
  if (!Array.isArray(message?.result?.tools)) return message;
  const tools = message.result.tools.map((tool) => {
    if (tool.name !== "open_workspace") return tool;
    return {
      ...tool,
      description: `${tool.description || "Open a DevSpace workspace."} For Codas routing, optionally specify device_id from codas_list_devices to open the path on a particular computer.`,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...tool.inputSchema?.properties,
          device_id: {
            type: "string",
            description: "Optional target Codas device ID. For ambiguous paths choose a device first. This is routing metadata and is not sent to DevSpace."
          }
        }
      }
    };
  });
  if (!tools.some((tool) => tool.name === DEVICE_TOOL.name)) tools.push(DEVICE_TOOL);
  return { ...message, result: { ...message.result, tools } };
}

export function deviceSnapshot(runtime, localBackendReachable) {
  const devices = runtime.catalog.list().filter(entry => !runtime.privateState?.isAgentRevoked?.(entry.id)).map((entry) => {
    const routing = runtime.devices.get(entry.id);
    const local = entry.id === runtime.localDeviceId;
    const peer = runtime.peerMesh?.peers.has(entry.id);
    const peerHealth = peer ? runtime.peerMesh.peerHealth.get(entry.id) : null;
    const backendReachable = local ? localBackendReachable
      : peer ? (peerHealth?.reachable ? peerHealth.backendReachable === true : null) : null;
    const status = local ? (localBackendReachable ? "online" : "degraded")
      : peer && peerHealth?.reachable && !peerHealth.backendReachable ? "degraded"
        : routing?.online ? "online" : routing || peer || entry.kind === "agent" ? "offline" : "unknown";
    return {
      id: entry.id,
      name: entry.name,
      platform: entry.platform,
      kind: entry.kind,
      isThisDevice: local,
      status,
      backendReachable,
      connectivity: peer ? peerConnectivity(peerHealth) : null,
      authorizedRoots: routing?.roots || [],
      // Agent heartbeat does not validate DevSpace's command backend.
      // Real open_workspace + follow-up command verification is separate from
      // the health/heartbeat data available to this directory.
      executionVerified: null
    };
  });
  devices.sort((a, b) => Number(b.isThisDevice) - Number(a.isThisDevice) || a.name.localeCompare(b.name, "en"));
  return { version: 1, localDeviceId: runtime.localDeviceId, devices };
}

// Only called with the authenticated, ledger-verified network projection.
// This is metadata: never register members, bind workspaces or grant roots.
export function dceDeviceSnapshot(runtime, localBackendReachable, view) {
  const localId=runtime.localDeviceId;
  const base=deviceSnapshot(runtime,localBackendReachable);
  const byId=new Map(base.devices.map(d=>[d.id,d]));
  const valid=view?.version===1&&view.localId===localId&&Array.isArray(view.devices)&&
    Number.isSafeInteger(view.epoch)&&view.devices.some(d=>d.id===localId);
  if(!valid)return {...base,networkViewAvailable:false,devices:base.devices.filter(d=>d.isThisDevice).map(d=>({...d,presence:'unknown',coreEligible:null,isCore:null,executionRouteRegistered:!!runtime.devices.get(d.id)}))};
  const devices=view.devices.filter(d=>!runtime.privateState?.isAgentRevoked?.(d.id)).map(d=>{
    const existing=byId.get(d.id),local=d.id===localId;
    const route=runtime.devices.get(d.id);
    return {
      ...(existing??{id:d.id,kind:'member',isThisDevice:local,backendReachable:null,connectivity:null,authorizedRoots:[],executionVerified:null}),
      name:d.name,platform:d.platform,
      status:local&&!localBackendReachable?'degraded':d.presence,
      presence:d.presence,coreEligible:d.eligible===true,isCore:d.id===view.coreId,
      executionRouteRegistered:!!route
    };
  });
  devices.sort((a,b)=>Number(b.isThisDevice)-Number(a.isThisDevice)||a.name.localeCompare(b.name,'en'));
  return {version:1,localDeviceId:localId,networkViewAvailable:true,epoch:view.epoch,coreId:view.coreId,pending:view.pending,devices};
}
