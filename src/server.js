import { DCE_WORKSPACE_PROFILE } from './dce-workspace-tools.js';
import http from "node:http";
import { TrafficUsage, handleUsageRoute } from "./traffic-usage.js";
import net from "node:net";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";
import { bearerToken, readBody, readJsonBody, sendJson } from "./http-utils.js";
import {
  bindOpenWorkspaceResponses,
  decideMcpRoute,
  parseMcpResponseBody,
  rewriteMcpRequest
} from "./mcp-routing.js";
import { createRouterRuntime } from "./runtime.js";
import { defaultStateDir, networkStatus } from "./private-state.js";
import { acquireCoreProcessGuard } from "./network-identity.js";
import { addRouterTools, deviceSnapshot, dceDeviceSnapshot, DCE_STATUS_TOOL, dceAcceptanceTools, isDeviceListTool } from "./mcp-device-tools.js";
import { coreDeviceInfo } from "./core-device-info.js";
import { peerConnectivity } from "./peer-diagnostics.js";
import { AGENT_SSE_PRESENCE_TTL_MS } from "./agent-timing.js";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade"
]);

function filteredHeaders(headers) {
  const output = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!HOP_BY_HOP.has(key.toLowerCase()) && value !== undefined) {
      output[key] = value;
    }
  }
  return output;
}

function peerForwardedHeaders(headers = {}) {
  const forwarded = {};
  for (const key of ["content-type", "accept", "mcp-protocol-version", "mcp-session-id", "mcp-method", "mcp-name"]) {
    if (typeof headers[key] === "string") forwarded[key] = headers[key];
  }
  return forwarded;
}

function bufferedRequest(config, request, body, {
  host = config.backendHost,
  port = config.backendPort,
  path = request.url
} = {}) {
  return new Promise((resolve, reject) => {
    const upstream = http.request({
      host,
      port,
      method: request.method,
      path,
      headers: {
        ...filteredHeaders(request.headers),
        host: `${host}:${port}`,
        "content-length": body.length
      },
      timeout: config.backendTimeoutMs
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        statusCode: response.statusCode || 502,
        statusMessage: response.statusMessage,
        headers: filteredHeaders(response.headers),
        body: Buffer.concat(chunks)
      }));
    });
    upstream.once("timeout", () => upstream.destroy(new Error("backend timeout")));
    upstream.once("error", reject);
    upstream.end(body);
  });
}

async function validateOuterAuthorization(config, request) {
  if (!request.headers.authorization) return false;
  const body = Buffer.from(JSON.stringify({
    jsonrpc: "2.0",
    id: "codassol-auth-probe",
    method: "ping"
  }));
  const probeRequest = {
    method: "POST",
    url: "/mcp",
    headers: {
      authorization: request.headers.authorization,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      // Authentication is independent of the caller's protocol negotiation.
      "mcp-protocol-version": "2025-03-26"
    }
  };
  const response = await bufferedRequest(config, probeRequest, body);
  if (response.statusCode === 401 || response.statusCode === 403) return false;
  if (response.statusCode !== 200) {
    // Fail closed without misreporting an outage/rate limit as expired login.
    throw Object.assign(new Error("Authorization verification unavailable"), {
      code: "AUTH_CHECK_UNAVAILABLE"
    });
  }
  return true;
}

function writeBufferedResponse(res, response) {
  res.writeHead(
    response.statusCode,
    response.statusMessage,
    filteredHeaders(response.headers)
  );
  res.end(response.body);
}

async function authorizeDcePublicRequest(config, req, res) {
  if (!config.dcePublicAccess) return true;
  try {
    await config.dcePublicAccess.authorize(bearerToken(req));
    return true;
  } catch (error) {
    sendDceAccessError(config, res, error);
    return false;
  }
}

function sendDceAccessError(config, res, error) {
  if (error?.code === "invalid_token") {
    res.writeHead(401, {
      "cache-control": "no-store", "content-type": "application/json",
      ...config.dcePublicAccess.unauthorizedHeaders()
    });
    res.end(JSON.stringify({ error: "invalid_token" }));
  } else {
    // An unreadable or stale revocation source is an availability failure,
    // not an indication that the public client must log in again.
    sendJson(res, 503, { error: "authorization_state_unavailable" });
  }
}

async function routeMcpRequest(req, res, config, runtime) {
  if (!runtime || req.method !== "POST" || req.url !== "/mcp") return false;
  const body = await readBody(req);
  let payload;
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    if (config.dceRequestGuard) {
      sendJson(res, 400, { error: "invalid_mcp_request" });
      return true;
    }
    return false;
  }
  // The opt-in acceptance Router defers its outer guard for MCP only.
  // Metadata reads already perform a fresh guard immediately before their
  // response. Retain the original early guard for every other MCP tool,
  // including workspace/token work, and keep the final dispatch guard.
  const acceptanceMetadata = config.dceAcceptanceStatus && !Array.isArray(payload) &&
    (payload?.method === 'tools/list' || (payload?.method === 'tools/call' &&
      (payload.params?.name === DCE_STATUS_TOOL || isDeviceListTool(payload.params?.name))));
  if (config.dceAcceptanceStatus && !acceptanceMetadata) {
    // Independent online checks for the same request. Never cache a grant.
    // Wait for both before local scope evaluation, preserving guard priority.
    const [guard, access] = await Promise.allSettled([
      Promise.resolve().then(() => config.dceRequestGuard(req)),
      Promise.resolve().then(() => config.dcePublicAccess.authorize(bearerToken(req)))
    ]);
    if (guard.status !== "fulfilled" || guard.value !== true) {
      sendJson(res, 503, { error: "core_authority_unavailable" });
      return true;
    }
    if (access.status === "rejected") {
      sendDceAccessError(config, res, access.reason);
      return true;
    }
  } else if (config.dceAcceptanceStatus && !await authorizeDcePublicRequest(config, req, res)) return true;
  // The remote adapter may only be invoked from a bound WSS request and
  // must enforce target-local scope, original grant and a durable start.
  // Local execution continues through the unchanged local scope checks.
  if (config.dceDispatchRemote && !acceptanceMetadata && payload?.method === 'tools/call') {
    const result=await config.dceDispatchRemote(req,payload);
    if(result?.state!=='local'){
      if(result?.state==='completed')sendJson(res,200,result.message);
      else sendJson(res,result?.state==='denied'?403:result?.state==='unavailable'?503:502,{error:result?.state==='denied'?'dce_remote_scope_denied':result?.state==='unavailable'?'dce_remote_unavailable':'upstream_outcome_unknown'});
      return true;
    }
  }
  if (config.dceAuthorizePayload && await config.dceAuthorizePayload(payload) !== true) {
    // A local-only Core cannot evaluate another device's directory grant.
    // Report missing transport only after the public and lease checks above.
    const target = payload?.params?.arguments?.device_id;
    if (config.dceAcceptanceStatus && config.dceWorkspaceToolProfile === DCE_WORKSPACE_PROFILE &&
        !config.dceDispatchRemote &&
        payload?.method === 'tools/call' && payload.params?.name === 'open_workspace' &&
        typeof target === 'string' && target.trim() && target !== runtime.localDeviceId) {
      sendJson(res, 503, { error: 'dce_remote_unavailable' });
      return true;
    }
    sendJson(res, 403, { error: "dce_local_scope_denied" });
    return true;
  }

  // Opt-in isolated DCE discovery/receipt. Keep the same public OAuth,
  // local scope and fresh lease checks as real backend execution.
  if (config.dceAcceptanceStatus && !Array.isArray(payload) &&
      (payload?.method === 'tools/list' || (payload?.method === 'tools/call' && payload.params?.name === DCE_STATUS_TOOL))) {
    if (!await authorizeDcePublicRequest(config, req, res)) return true;
    if (await config.dceRequestGuard(req) !== true) {
      sendJson(res, 503, { error: 'core_authority_unavailable' });
      return true;
    }
    if (payload.method === 'tools/list') {
      if (payload.params?.cursor != null) { sendJson(res, 400, { error: 'invalid_cursor' }); return true; }
      sendJson(res, 200, { jsonrpc: '2.0', id: payload.id, result: { tools: dceAcceptanceTools(config.dceWorkspaceToolProfile) } });
      return true;
    }
    const data = config.dceAcceptanceStatus();
    if (!data) { sendJson(res, 503, { error: 'core_authority_unavailable' }); return true; }
    sendJson(res, 200, { jsonrpc: '2.0', id: payload.id, result: { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data } });
    return true;
  }

  const deviceToolCall = !Array.isArray(payload) && payload?.method === "tools/call" &&
    isDeviceListTool(payload.params?.name);
  if (deviceToolCall) {
    if (!config.dcePublicAccess && !await validateOuterAuthorization(config, req)) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }
    // Fetch the display projection before the final OAuth / authority proof.
    // An election or revocation during this read must still fence the response.
    const hasDceView=config.dceAcceptanceStatus&&typeof runtime.readDceNetworkView==='function';
    // Only for an admitted DCE roster read. Probe concurrently so a slow
    // backend cannot delay the response after its final authorization checks.
    const [view,localHealth] = hasDceView ? await Promise.all([
      runtime.readDceNetworkView().catch(()=>null), probeBackend(config)
    ]) : [null,null];
    if (!await authorizeDcePublicRequest(config, req, res)) return true;
    if (config.dceRequestGuard && await config.dceRequestGuard(req) !== true) {
      sendJson(res, 503, { error: "core_authority_unavailable" });
      return true;
    }
    const backendReachable=hasDceView ? localHealth : await probeBackend(config);
    const data=hasDceView
      ? dceDeviceSnapshot(runtime,backendReachable,view)
      : deviceSnapshot(runtime,backendReachable);
    sendJson(res, 200, {
      jsonrpc: "2.0", id: payload.id,
      result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data }
    });
    return true;
  }

  if (!config.dceRequestGuard) await runtime.peerMesh?.recoverBindings(payload);

  const decision = decideMcpRoute(payload, runtime);
  const routedPayload = rewriteMcpRequest(payload, decision);
  const forwardedBody = routedPayload === payload ? body : Buffer.from(JSON.stringify(routedPayload));
  let response;
  if (decision.deviceId === runtime.localDeviceId) {
    let localRequest = req;
    if (config.dcePublicAccess) {
      // The verified public bearer is never sent to DevSpace. Obtain the
      // existing locally authorized token before the final live lease check.
      let token;
      try { token = await config.dceLocalAccessToken(); } catch {}
      if (typeof token !== "string" || !token || /\s/.test(token)) {
        sendJson(res, 503, { error: "local_authorization_unavailable" });
        return true;
      }
      localRequest = { method: req.method, url: req.url, headers: {
        ...peerForwardedHeaders(req.headers), authorization: `Bearer ${token}`
      }};
      // Local OAuth acquisition can await network/IPC. Check revocation and
      // local consent again instead of dispatching on the earlier decision.
      if (!await authorizeDcePublicRequest(config, req, res)) return true;
      if (await config.dceAuthorizePayload(payload) !== true) {
        sendJson(res, 403, { error: "dce_local_scope_denied" });
        return true;
      }
    }
    if (config.dceRequestGuard && await config.dceRequestGuard(req) !== true) {
      sendJson(res, 503, { error: "core_authority_unavailable" });
      return true;
    }
    // The workspace policy, public OAuth, fresh Owner decision and final
    // authority check above also gate reads of advertised personal context.
    const personal=config.dcePublicAccess&&config.dceRequestGuard&&config.dceObserveWorkspaceResult
      ?config.dcePersonalContext:null;
    response = (await personal?.read(payload)) ?? await bufferedRequest(config, localRequest, forwardedBody);
    if (config.dcePublicAccess && response.statusCode === 401) {
      // A failed *local* grant must not expose the backend's issuer or ask
      // the caller to replace its still-valid, stable public credential.
      sendJson(res, 503, { error: "local_authorization_unavailable" });
      return true;
    }
  } else {
    if (config.dceRequestGuard) {
      // Distributed dispatch requires durable target start fencing and
      // migrated member credentials, neither granted by a leader lease.
      sendJson(res, 403, { error: "dce_remote_execution_not_enabled" });
      return true;
    }
    const authorized = await validateOuterAuthorization(config, req);
    if (!authorized) {
      sendJson(res, 401, { error: "unauthorized" });
      return true;
    }
    const job = {
        type: "devspace-http",
        request: {
          method: req.method,
          path: req.url,
          // The caller's local DevSpace OAuth bearer must never leave its
          // Router. The executing node obtains its own local credential.
          headers: peerForwardedHeaders(req.headers),
          bodyBase64: forwardedBody.toString("base64")
        }
      };
    const remote = runtime.peerMesh?.peers.has(decision.deviceId)
      ? await runtime.peerMesh.execute(decision.deviceId, job)
      : await runtime.agentHub.enqueue(
          decision.deviceId, job,
          { timeoutMs: Math.max(config.backendTimeoutMs, 60_000) }
        );
    response = {
      statusCode: remote.statusCode,
      headers: remote.statusCode === 401
        ? { "content-type": "application/json; charset=utf-8" }
        : filteredHeaders(remote.headers || {}),
      body: remote.statusCode === 401
        ? Buffer.from(JSON.stringify({
          error: "remote_devspace_authorization_failed"
        }))
        : Buffer.from(remote.bodyBase64 || "", "base64")
    };
  }

  if (config.dceObserveWorkspaceResult && response.statusCode >= 200 && response.statusCode < 300) {
    const parsed = parseMcpResponseBody(response.headers["content-type"], response.body);
    const matching = (Array.isArray(parsed) ? parsed : [parsed]).filter(m => m?.jsonrpc === "2.0" && m.id === payload.id);
    if (matching.length !== 1) throw new Error("Unverified workspace response");
    await config.dceObserveWorkspaceResult(payload, matching[0]);
    if (config.dcePersonalContext && decision.deviceId === runtime.localDeviceId &&
        config.dcePublicAccess && config.dceRequestGuard && payload.params?.name==='open_workspace') {
      await config.dcePersonalContext.attach(matching[0]);
      const body=Buffer.from(JSON.stringify(parsed));
      if(body.length<=256*1024){
        response={...response,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store'},body};
      }
    }
  }
  if (decision.openWorkspaceCalls.length && response.statusCode >= 200 && response.statusCode < 300) {
    const responsePayload = parseMcpResponseBody(
      response.headers["content-type"],
      response.body
    );
    await bindOpenWorkspaceResponses(responsePayload, decision, runtime);
  }
  if (!Array.isArray(payload) && payload?.method === "tools/list" &&
      response.statusCode >= 200 && response.statusCode < 300) {
    const parsed = parseMcpResponseBody(response.headers["content-type"], response.body);
    const enriched = addRouterTools(parsed);
    if (enriched !== parsed) {
      response = {
        ...response,
        headers: { ...response.headers, "content-type": "application/json; charset=utf-8" },
        body: Buffer.from(JSON.stringify(enriched))
      };
      delete response.headers["content-length"];
    }
  }
  writeBufferedResponse(res, response);
  return true;
}

async function handlePeerRoute(req, res, config, runtime) {
  if (!runtime || !req.url?.startsWith("/_codassol/peer/")) return false;
  if (runtime.privateState.network) {
    sendJson(res, 403, { error: "legacy_peer_protocol_disabled" });
    return true;
  }
  if (!runtime.privateState.verifyPeerToken(bearerToken(req))) {
    sendJson(res, 401, { error: "invalid_peer_token" });
    return true;
  }
  if (req.url === "/_codassol/peer/info" && req.method === "GET") {
    const local = runtime.devices.get(runtime.localDeviceId);
    sendJson(res, 200, {
      protocol: 2, catalogVersion: 1, id: runtime.localDeviceId,
      installationId: runtime.privateState.installationId,
      label: runtime.catalog.get(runtime.localDeviceId)?.name || local.label,
      platform: local.platform, roots: local.roots,
      backendReachable: await probeBackend(config)
    });
    return true;
  }
  if (req.url === "/_codassol/peer/catalog") {
    if (req.method === "GET") {
      sendJson(res, 200, runtime.catalog.snapshot());
      return true;
    }
    if (req.method === "POST") {
      const snapshot = await readJsonBody(req, { maxBytes: 512_000 });
      const changed = await runtime.catalog.merge(snapshot);
      sendJson(res, 200, { ok: true, changed });
      return true;
    }
  }
  if (req.url.startsWith("/_codassol/peer/binding?") && req.method === "GET") {
    const id = new URL(req.url, "http://localhost").searchParams.get("workspace_id");
    const binding = id ? runtime.bindings.get(id) : null;
    const localBinding = binding?.deviceId === runtime.localDeviceId ? binding : null;
    sendJson(res, 200, localBinding
      ? { found: true, deviceId: localBinding.deviceId, root: localBinding.root, mode: localBinding.mode }
      : { found: false });
    return true;
  }
  if (req.url === "/_codassol/peer/execute" && req.method === "POST") {
    const job = await readJsonBody(req, { maxBytes: 40_000_000 });
    const request = job?.request;
    if (job?.type !== "devspace-http" || request?.method !== "POST" ||
        request?.path !== "/mcp" || typeof request.bodyBase64 !== "string" ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(request.bodyBase64)) {
      sendJson(res, 400, { error: "invalid_peer_request" });
      return true;
    }
    const body = Buffer.from(request.bodyBase64, "base64");
    if (body.length > 20_000_000) {
      sendJson(res, 413, { error: "peer_request_too_large" });
      return true;
    }
    const parsed = JSON.parse(body.toString("utf8"));
    const response = await runtime.peerOAuth.authorizedFetch("/mcp", {
      method: "POST", headers: peerForwardedHeaders(request.headers), body
    });
    const resultBody = Buffer.from(await response.arrayBuffer());
    const responseHeaders = Object.fromEntries(response.headers.entries());
    if (response.ok) {
      const calls = (Array.isArray(parsed) ? parsed : [parsed])
        .filter((message) => message?.method === "tools/call" && message.params?.name === "open_workspace")
        .map((message) => ({ requestId: message.id, deviceId: runtime.localDeviceId }));
      if (calls.length) {
        const responsePayload = parseMcpResponseBody(response.headers.get("content-type"), resultBody);
        await bindOpenWorkspaceResponses(responsePayload, { openWorkspaceCalls: calls }, runtime);
      }
    }
    sendJson(res, 200, {
      statusCode: response.status,
      headers: filteredHeaders(responseHeaders),
      bodyBase64: resultBody.toString("base64")
    });
    return true;
  }
  sendJson(res, 404, { error: "peer_route_not_found" });
  return true;
}

async function handleNetworkRoute(req, res, runtime) {
  if (!req.url?.startsWith("/_codassol/network")) return false;
  const state = runtime?.privateState;
  const network = state?.network;
  if (!network || runtime.localDeviceId !== network.coreNodeId) {
    sendJson(res, 409, { error: "explicit_network_not_initialized" }); return true;
  }
  if (req.url.startsWith("/_codassol/network/ingress-proof/")) {
    const proof = req.method === "GET" ? runtime.ingressVerifier?.proof(req.url) : null;
    if (!proof) { sendJson(res, 404, { error: "proof_not_found" }); return true; }
    sendJson(res, 200, proof); return true;
  }
  const token = bearerToken(req);
  if (req.url === "/_codassol/network/join" && req.method === "POST") {
    const body = await readJsonBody(req, { maxBytes: 32_768 });
    if (body?.networkId !== network.networkId) {
      sendJson(res, 409, { error: "network_mismatch" }); return true;
    }
    // A fresh network may never replace an existing catalog identity, even
    // when a different valid invitation is presented.
    if (typeof body.id !== "string" || runtime.catalog.get(body.id)) {
      sendJson(res, 409, { error: "node_identity_reserved" }); return true;
    }
    let joined;
    try {
      const allowScoped = await runtime.migrationJoinGuard?.(token,body) === true;
      joined = await state.enrollNetworkAgent(body, token, {allowScoped});
    }
    catch {
      // No invitation material or state-file error is returned to a caller.
      sendJson(res, 403, { error: "invitation_or_membership_rejected" }); return true;
    }
    // Joining is not a liveness or execution grant. A separately approved
    // native activation path is required before the member can become routable.
    await runtime.catalog.observe({ id: joined.agent.id, defaultName: joined.agent.label,
      platform: joined.agent.platform, kind: "agent" });
    sendJson(res, 201, { ok: true, network: joined.network,
      deviceId: joined.agent.id, agentToken: joined.token });
    return true;
  }
  if (req.url === "/_codassol/network/presence" || req.url === "/_codassol/network/presence/ack" || req.url === "/_codassol/network/presence/listing") {
    const identity = state.authenticateAgent(token);
    if (!identity || runtime.agentMutations?.has(identity.id)) { sendJson(res, 401, { error: "invalid_member_token" }); return true; }
    if (req.headers["x-codas-network-id"] !== network.networkId ||
        req.headers["x-codas-core-epoch"] !== String(network.epoch) ||
        req.headers["x-codas-node-id"] !== identity.id) {
      sendJson(res, 409, { error: "network_identity_mismatch" }); return true;
    }
    if (req.url.endsWith("/listing") && req.method === "POST") {
      const body = await readJsonBody(req, { maxBytes: 32_768 });
      if (!state.authenticateAgent(token) || runtime.agentMutations?.has(identity.id)) {
        sendJson(res, 401, { error: "invalid_member_token" }); return true;
      }
      if (!runtime.networkPresence.completeListing(identity.id, body?.sessionId, body?.jobId, body?.result)) {
        sendJson(res, 409, { error: "listing_result_invalid" }); return true;
      }
      res.writeHead(204, { "cache-control": "no-store" }); res.end(); return true;
    }
    if (req.url.endsWith("/ack") && req.method === "POST") {
      const body = await readJsonBody(req, { maxBytes: 1024 });
      if (!state.authenticateAgent(token) || runtime.agentMutations?.has(identity.id)) { sendJson(res, 401, { error: "invalid_member_token" }); return true; }
      if (!runtime.networkPresence.ack(identity.id, body?.sessionId, body?.challenge)) {
        sendJson(res, 409, { error: "presence_challenge_invalid" }); return true;
      }
      res.writeHead(204, { "cache-control": "no-store" }); res.end(); return true;
    }
    if (req.url === "/_codassol/network/presence" && req.method === "GET") {
      if (!runtime.networkPresence.open(identity.id, res,
          () => !state.handoffFrozen && !state.replicationBlocked &&
            (!state.witnessRequired || runtime.networkAuthority?.isLocallyValid()===true) &&
            !runtime.agentMutations?.has(identity.id) && state.authenticateAgent(token)?.id === identity.id,
          { networkId: network.networkId, deviceId: identity.id, coreEpoch: network.epoch,
            executionEnabled: false })) {
        sendJson(res, 409, { error: "presence_already_active" });
      }
      return true;
    }
    sendJson(res, 405, { error: "presence_method_not_allowed" }); return true;
  }
  if (req.url === "/_codassol/network/probe" && req.method === "GET") {
    const identity = state.authenticateAgent(token);
    if (!identity) { sendJson(res, 401, { error: "invalid_member_token" }); return true; }
    if (req.headers["x-codas-network-id"] !== network.networkId ||
        req.headers["x-codas-core-epoch"] !== String(network.epoch) ||
        req.headers["x-codas-node-id"] !== identity.id) {
      sendJson(res, 409, { error: "network_identity_mismatch" }); return true;
    }
    // A bounded SSE framing probe, not a persistent connection or liveness
    // registration. No task transport is enabled by this endpoint.
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store", "x-accel-buffering": "no" });
    res.end("event: ready\ndata: " + JSON.stringify({ networkId: network.networkId,
      deviceId: identity.id, coreEpoch: network.epoch, executionEnabled: false }) + "\n\n");
    return true;
  }
  if (req.url === "/_codassol/network/member" && req.method === "GET") {
    const identity = state.authenticateAgent(token);
    if (!identity) { sendJson(res, 401, { error: "invalid_member_token" }); return true; }
    sendJson(res, 200, { ok: true, networkId: network.networkId,
      deviceId: identity.id, coreEpoch: network.epoch, executionEnabled: false,
      ...(state.witnessRequired ? {coreNodeId:network.coreNodeId,ownerId:network.ownerId} : {}) });
    return true;
  }
  if (!state.verifyAdminToken(token)) {
    sendJson(res, 401, { error: "invalid_admin_token" }); return true;
  }
  if (req.url === "/_codassol/network" && req.method === "GET") {
    sendJson(res, 200, { ok: true, network }); return true;
  }
  if (req.url === "/_codassol/network/members" && req.method === "GET") {
    const members = state.listAgents().map(agent => ({
      id: agent.id, name: agent.label, platform: agent.platform,
      connected: runtime.networkPresence.status(agent.id), executionEnabled: false
    }));
    sendJson(res, 200, { ok: true, members }); return true;
  }
  if (req.url === "/_codassol/network/invitations" && req.method === "GET") {
    sendJson(res, 200, { ok: true, ...state.listNetworkInvitations() }); return true;
  }
  if (req.url === "/_codassol/network/invitations" && req.method === "DELETE") {
    sendJson(res, 200, { ok: true, ...await state.cancelNetworkInvitations() }); return true;
  }
  if (req.url === "/_codassol/network/invitations" && req.method === "POST") {
    const body = await readJsonBody(req, { maxBytes: 1024 });
    const invitation = await state.issueNetworkInvitation({ ttlMs: body?.ttlMs });
    sendJson(res, 201, { ok: true, ...invitation }); return true;
  }
  sendJson(res, 404, { error: "network_route_not_found" }); return true;
}

function removableAgent(runtime, id) {
  return id !== runtime.localDeviceId && !runtime.peerMesh?.peers.has(id) &&
    runtime.catalog.get(id)?.kind === "agent" && Boolean(runtime.privateState.getAgent(id));
}

function mutationSet(runtime) { return runtime.agentMutations ||= new Set(); }

async function handleDeviceRoute(req, res, config, runtime) {
  if (!runtime || !req.url?.startsWith("/_codassol/devices")) return false;
  if (!runtime.privateState.verifyAdminToken(bearerToken(req))) {
    sendJson(res, 401, { error: "invalid_admin_token" });
    return true;
  }
  if (req.url === "/_codassol/devices" && req.method === "GET") {
    const localBackend = await probeBackend(config);
    const devices = runtime.catalog.list().filter(entry => !runtime.privateState.isAgentRevoked(entry.id)).map((entry) => {
      const routing = runtime.devices.get(entry.id);
      const local = entry.id === runtime.localDeviceId;
      const peer = runtime.peerMesh?.peers.has(entry.id);
      const health = peer ? runtime.peerMesh.peerHealth.get(entry.id) : null;
      const status = local
        ? (localBackend ? "online" : "degraded")
        : peer && health?.reachable && !health.backendReachable
          ? "degraded"
          : routing?.online ? "online"
            : routing || peer || entry.kind === "agent" ? "offline" : "unknown";
      return {
        id: entry.id,
        installationId: entry.installationId,
        name: entry.name,
        platform: entry.platform,
        kind: entry.kind,
        isThisDevice: local,
        canRemove: removableAgent(runtime, entry.id),
        status,
        online: status === "online",
        // Agent heartbeat only proves control-plane reachability. The legacy
        // Agent may poll successfully while its local DevSpace is down.
        // Reserve backendReachable for an independently checked backend.
        backendReachable: local ? localBackend : peer ? (health?.reachable ? health.backendReachable === true : null)
          : null,
        // A health probe is not equivalent to open_workspace + command execution.
        // No current Registry writer supplies a fresh end-to-end proof.
        executionVerified: null,
        connectivity: peer ? peerConnectivity(health) : null,
        lastSeenAt: local ? Date.now() : peer ? (health?.lastOnlineAt ?? null)
          : routing?.lastSeenAt ?? null,
        revision: entry.rename?.revision ?? null
      };
    });
    devices.sort((a, b) => Number(b.isThisDevice) - Number(a.isThisDevice) ||
      a.name.localeCompare(b.name, "en"));
    sendJson(res, 200, { version: 1, localDeviceId: runtime.localDeviceId, devices });
    return true;
  }

  if (req.url.startsWith("/_codassol/devices/") && req.method === "DELETE") {
    const suffix = req.url.slice("/_codassol/devices/".length);
    if (!suffix || /[/?#]/.test(suffix)) {
      sendJson(res, 400, { error: "invalid_device_id" }); return true;
    }
    const id = decodeURIComponent(suffix);
    if (!removableAgent(runtime, id)) {
      sendJson(res, 409, { error: "device_removal_unsupported" }); return true;
    }
    const mutations = mutationSet(runtime);
    if (mutations.has(id)) {
      sendJson(res, 409, { error: "device_mutation_in_progress" }); return true;
    }
    mutations.add(id);
    try {
      runtime.agentHub.revokeDevice(id);
      runtime.networkPresence?.close(id);
      runtime.devices.unregister(id);
      await Promise.all([
        runtime.privateState.revokeAgent(id),
        runtime.bindings.revokeDevice(id)
      ]);
      sendJson(res, 200, { ok: true, revoked: true, id });
    } finally { mutations.delete(id); }
    return true;
  }

  if (req.url.startsWith("/_codassol/devices/") && req.method === "PATCH") {
    const suffix = req.url.slice("/_codassol/devices/".length);
    if (!suffix || suffix.includes("/") || suffix.includes("?") || suffix.includes("#")) {
      sendJson(res, 400, { error: "invalid_device_id" });
      return true;
    }
    const id = decodeURIComponent(suffix);
    const body = await readJsonBody(req, { maxBytes: 2048 });
    const device = await runtime.catalog.rename(id, body?.name);
    if (!device) {
      sendJson(res, 404, { error: "device_not_registered" });
      return true;
    }
    const sync = await runtime.peerMesh?.publishCatalog() || { attempted: 0, delivered: 0 };
    sendJson(res, 200, { ok: true, device: { id: device.id, name: device.name }, sync });
    return true;
  }
  sendJson(res, 405, { error: "device_route_not_found" });
  return true;
}

export function probeBackend(config, timeoutMs = 750) {
  if (config.membershipOnly) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.createConnection({
      host: config.backendHost,
      port: config.backendPort
    });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function agentIdentity(runtime, req) {
  if (!runtime) return null;
  return runtime.privateState.authenticateAgent(bearerToken(req));
}

function ensureRegisteredDevice(runtime, identity, patch = {}) {
  const existing = runtime.devices.get(identity.id);
  if (!existing) {
    return runtime.devices.register({
      id: identity.id,
      label: identity.label,
      platform: identity.platform,
      presence: "heartbeat",
      roots: patch.roots ?? identity.roots ?? [],
      capabilities: patch.capabilities ?? identity.capabilities ?? [],
      ...(patch.heartbeatTtlMs ? { heartbeatTtlMs: patch.heartbeatTtlMs } : {})
    });
  }
  return runtime.devices.heartbeat(identity.id, {
    roots: patch.roots ?? existing.roots,
    capabilities: patch.capabilities ?? existing.capabilities,
    ...(patch.heartbeatTtlMs ? { heartbeatTtlMs: patch.heartbeatTtlMs } : {})
  });
}

async function handleAgentRoute(req, res, runtime) {
  if (!runtime || !req.url?.startsWith("/_codassol/agent/")) return false;

  if (req.url === "/_codassol/agent/enroll" && req.method === "POST") {
    if (runtime.privateState.network) {
      sendJson(res, 403, { error: "network_invitation_required" }); return true;
    }
    if (!runtime.privateState.verifyPairingToken(bearerToken(req))) {
      sendJson(res, 401, { error: "invalid_pairing_token" });
      return true;
    }
    const body = await readJsonBody(req);
    if (typeof body.id !== "string" || !body.id.trim() || body.id !== body.id.trim() ||
        body.id.length > 128 || ["__proto__", "constructor", "prototype"].includes(body.id)) {
      sendJson(res, 400, { error: "invalid_device_id" }); return true;
    }
    const knownDevice = runtime.catalog.get(body.id);
    const sameRouterInstallation = knownDevice?.kind === "router" &&
      typeof knownDevice.installationId === "string" &&
      body.installationId === knownDevice.installationId;
    if (body.id === runtime.localDeviceId || runtime.peerMesh?.peers.has(body.id) ||
        (knownDevice?.kind === "router" && !sameRouterInstallation) ||
        (knownDevice && !runtime.privateState.getAgent(body.id) &&
          !(knownDevice.kind === "agent" && runtime.privateState.isAgentRevoked(body.id) &&
            knownDevice.platform === body.platform) && !sameRouterInstallation)) {
      sendJson(res, 409, { error: "device_id_reserved_by_router_node" });
      return true;
    }
    const mutations = mutationSet(runtime);
    if (mutations.has(body.id)) {
      sendJson(res, 409, { error: "device_mutation_in_progress" }); return true;
    }
    mutations.add(body.id);
    try {
    const enrolled = await runtime.privateState.enrollAgent(body);
    await runtime.catalog.observe({
      id: enrolled.agent.id,
      defaultName: enrolled.agent.label,
      platform: enrolled.agent.platform,
      kind: sameRouterInstallation ? "router" : "agent",
      ...(sameRouterInstallation ? { installationId: knownDevice.installationId } : {})
    });
    runtime.devices.register({
      id: enrolled.agent.id,
      label: enrolled.agent.label,
      platform: enrolled.agent.platform,
      presence: "heartbeat",
      roots: enrolled.agent.roots,
      capabilities: enrolled.agent.capabilities
    });
    runtime.agentHub.allowDevice(enrolled.agent.id);
    runtime.bindings.allowDevice(enrolled.agent.id);
    sendJson(res, 201, {
      ok: true,
      deviceId: enrolled.agent.id,
      agentToken: enrolled.token,
      heartbeatIntervalMs: 10_000
    });
    } finally { mutations.delete(body.id); }
    return true;
  }

  const identity = agentIdentity(runtime, req);
  if (!identity) {
    sendJson(res, 401, { error: "invalid_agent_token" });
    return true;
  }
  if (runtime.privateState.network) {
    // New-network membership intentionally does not enable the legacy remote
    // execution protocol. Native activation and scoped authorization are gates.
    sendJson(res, 403, { error: "member_execution_not_enabled" }); return true;
  }
  if (identity.id === runtime.localDeviceId || runtime.peerMesh?.peers.has(identity.id)) {
    sendJson(res, 409, { error: "device_id_reserved_by_router_node" });
    return true;
  }

  // Legacy display-only view. Keep the new-network execution gate above
  // intact; this endpoint neither conveys nor changes election authority.
  if (req.url === "/_codassol/agent/network-view" && req.method === "GET") {
    const snapshot = deviceSnapshot(runtime, runtime.devices.get(runtime.localDeviceId)?.online === true);
    const devices = snapshot.devices.map(d => ({id:d.id,name:d.name,platform:d.platform,
      formFactor:d.id === runtime.localDeviceId ? coreDeviceInfo(runtime).formFactor : ['android','ios'].includes(d.platform) ? 'phone' : 'unknown',
      presence:d.status === 'online' ? 'online' : d.status === 'offline' ? 'offline' : 'unknown',
      eligible:d.id === runtime.localDeviceId}));
    if (!devices.some(d=>d.id===identity.id) || !devices.some(d=>d.id===runtime.localDeviceId)) {
      sendJson(res,409,{error:'network_view_unavailable'});return true;
    }
    res.setHeader('Cache-Control','no-store');
    sendJson(res,200,{version:1,localId:identity.id,coreId:runtime.localDeviceId,epoch:0,pending:false,devices});
    return true;
  }

  if (req.url === "/_codassol/agent/heartbeat" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!agentIdentity(runtime, req)) { sendJson(res, 401, { error: "invalid_agent_token" }); return true; }
    if (body.streamId !== undefined && !runtime.agentHub.renewStream(identity.id, body.streamId)) {
      sendJson(res, 409, { error: "stream_lease_expired" });
      return true;
    }
    const device = ensureRegisteredDevice(runtime, identity, body.streamId ? { ...body, heartbeatTtlMs: 90_000 } : body);
    sendJson(res, 200, { ok: true, deviceId: device.id, online: device.online });
    return true;
  }

  if (req.url === "/_codassol/agent/events" && req.method === "GET") {
    // SSE is downstream-only. Agent results and positive liveness reports
    // continue to use authenticated POSTs. Keepalive comments are not ACKs.
    const sendEvent = (name, data) => {
      if (res.destroyed || res.writableEnded) return false;
      if (res.writableLength > 256_000) {
        res.destroy();
        return false;
      }
      res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    };
    const leased = req.headers["x-codas-stream-lease"] === "1";
    const leaseMs = leased ? 90_000 : 0;
    let unsubscribe;
    try {
      // Reserve the sole consumer before sending response headers.
      unsubscribe = runtime.agentHub.subscribe(
        identity.id, (job) => sendEvent("job", { job }),
        () => { if (!res.destroyed) res.destroy(); },
        { leaseMs, previousStreamId: leased ? req.headers["x-codas-previous-stream"] : undefined }
      );
    } catch (error) {
      sendJson(res, 409, { error: error.code || "agent_consumer_active" });
      return true;
    }
    ensureRegisteredDevice(runtime, identity, { heartbeatTtlMs: leaseMs || AGENT_SSE_PRESENCE_TTL_MS });
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
      "connection": "keep-alive"
    });
    res.flushHeaders();
    sendEvent("ready", { deviceId: identity.id, protocol: 1, serverTime: Date.now(),
      coreDevice: coreDeviceInfo(runtime),
      ...(leased ? { streamId: unsubscribe.streamId, leaseMs, heartbeatIntervalMs: 20_000 } : {}) });
    const keepalive = setInterval(() => {
      if (leased && runtime.agentHub.expireStream(identity.id)) return;
      if (!res.destroyed && !res.writableEnded) {
        if (res.writableLength > 256_000) {
          res.destroy();
          return;
        }
        res.write(": keepalive\n\n");
      }
    }, 20_000);
    keepalive.unref?.();
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(keepalive);
      const owned = unsubscribe();
      // Drop back to the legacy timeout only when a stream really closes;
      // a GET request finishing by itself is not an SSE disconnection.
      const device = runtime.devices.get(identity.id);
      if (owned && device?.heartbeatTtlMs === AGENT_SSE_PRESENCE_TTL_MS) {
        runtime.devices.setHeartbeatTtl(identity.id, 30_000);
      }
    };
    res.once("close", cleanup);
    req.once("close", () => {
      // A finished GET request does not mean the response stream closed.
      if (res.destroyed) cleanup();
    });
    return true;
  }

  if (req.url === "/_codassol/agent/poll" && req.method === "POST") {
    ensureRegisteredDevice(runtime, identity);
    let job;
    try {
      job = await runtime.agentHub.poll(identity.id);
    } catch (error) {
      if (error.code !== "AGENT_CONSUMER_ACTIVE") throw error;
      sendJson(res, 409, { error: "agent_consumer_active" });
      return true;
    }
    if (!agentIdentity(runtime, req)) { sendJson(res, 401, { error: "invalid_agent_token" }); return true; }
    sendJson(res, 200, { ok: true, job });
    return true;
  }

  if (req.url === "/_codassol/agent/result" && req.method === "POST") {
    ensureRegisteredDevice(runtime, identity);
    const body = await readJsonBody(req);
    if (!agentIdentity(runtime, req)) { sendJson(res, 401, { error: "invalid_agent_token" }); return true; }
    const accepted = body.ok
      ? runtime.agentHub.complete(identity.id, body.jobId, body.result)
      : runtime.agentHub.fail(identity.id, body.jobId, body.error);
    if (!accepted) {
      sendJson(res, 409, { error: "unknown_or_mismatched_job" });
      return true;
    }
    sendJson(res, 200, { ok: true });
    return true;
  }

  sendJson(res, 404, { error: "agent_route_not_found" });
  return true;
}

export function createRouterServer(config = loadConfig(), runtime = null) {
  if (config.dceAcceptanceStatus !== undefined && (typeof config.dceAcceptanceStatus !== 'function' || !config.dcePublicAccess || typeof config.dceAuthorizePayload !== 'function' || typeof config.dceRequestGuard !== 'function')) {
    throw new Error('DCE acceptance discovery requires fenced public authorization');
  }
  if (config.dceRequestGuard !== undefined &&
      (typeof config.dceRequestGuard !== "function" || !runtime ||
       config.listenHost !== "127.0.0.1")) {
    throw new Error("Explicit loopback DCE request guard and Router runtime required");
  }
  if (config.dcePublicAccess !== undefined || config.dceLocalAccessToken !== undefined) {
    if (typeof config.dceRequestGuard !== "function" ||
        typeof config.dcePublicAccess?.authorize !== "function" ||
        typeof config.dcePublicAccess?.unauthorizedHeaders !== "function" ||
        typeof config.dceLocalAccessToken !== "function" ||
        typeof config.dceAuthorizePayload !== "function") {
      throw new Error("Complete fenced public authorization adapters required");
    }
  }
  const usage = new TrafficUsage({ stateDir: runtime?.stateDir || config.stateDir, persist: Boolean(runtime?.stateDir || config.stateDir) });
  const server = http.createServer(async (req, res) => {
    if (config.dceRequestGuard) {
      if (config.dceBindRoute && config.dceBindRoute(req) !== true) {
        sendJson(res, 403, { error: 'invalid_local_route_ticket' });
        return;
      }
      // The acceptance-only MCP handler owns its early/final checks. Do
      // not let an unguarded request traverse generic Router handlers.
      if (config.dceAcceptanceStatus && req.method === "POST" && req.url === "/mcp") {
        usage.track(req, res);
        try {
          if (!await routeMcpRequest(req, res, config, runtime)) sendJson(res, 403, { error: "dce_route_not_enabled" });
        } catch (error) {
          sendJson(res, 502, { error: error?.code || "mcp_routing_failed", message: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      let permitted = false;
      try { permitted = await config.dceRequestGuard(req) === true; } catch {}
      if (!permitted) {
        sendJson(res, 503, { error: "core_authority_unavailable" });
        return;
      }
      // Only existing MCP dispatch and health are in this initial gated
      // execution adapter. Legacy membership/admin mutation remains disabled
      // until migration and replication have their own live authority gate.
      if (!((req.method === "POST" && req.url === "/mcp") ||
          (req.method === "GET" && req.url === "/_codassol/health"))) {
        sendJson(res, 403, { error: "dce_route_not_enabled" });
        return;
      }
      if (req.url === "/mcp" && !await authorizeDcePublicRequest(config, req, res)) return;
    }
    if(runtime?.privateState?.witnessRequired){
      let permitted=false;
      try {
        permitted=config.membershipOnly===true && !runtime.privateState.handoffFrozen && !runtime.privateState.replicationBlocked &&
          await runtime.networkAuthority?.authorizeRequest()===true && !runtime.privateState.handoffFrozen && !runtime.privateState.replicationBlocked;
      } catch { /* fail closed */ }
      if(!permitted){
        runtime.networkPresence?.closeAll();
        runtime.agentHub?.closeStreams();
        sendJson(res,503,{error:"core_authority_unavailable"}); return;
      }
    }
    if (handleUsageRoute(req, res, runtime, usage)) return;
    usage.track(req, res);
    if (req.url?.startsWith("/_codassol/migration/")) {
      if (req.url !== "/_codassol/migration/invitation" || req.method !== "POST" ||
          !runtime?.migrationBridge || runtime.privateState.network) {
        sendJson(res,404,{error:"migration_unavailable"}); return;
      }
      try {
        const body=await readJsonBody(req,{maxBytes:1024});
        const grant=await runtime.migrationBridge.exchange(bearerToken(req),body);
        sendJson(res,201,grant);
      } catch {
        sendJson(res,403,{error:"migration_rejected"});
      }
      return;
    }
    try {
      if (await handleNetworkRoute(req, res, runtime)) return;
    } catch {
      sendJson(res, 400, { error: "network_request_failed" });
      return;
    }
    try {
      if (await handlePeerRoute(req, res, config, runtime)) return;
    } catch (error) {
      sendJson(res, 502, {
        error: "peer_request_failed",
        message: error instanceof Error ? error.message : String(error)
      });
      return;
    }
    try {
      if (await handleDeviceRoute(req, res, config, runtime)) return;
    } catch (error) {
      sendJson(res, 400, {
        error: "device_request_failed",
        message: error instanceof Error ? error.message : String(error)
      });
      return;
    }
    try {
      if (await handleAgentRoute(req, res, runtime)) return;
    } catch (error) {
      sendJson(res, 400, {
        error: "agent_request_failed",
        message: error instanceof Error ? error.message : String(error)
      });
      return;
    }

    // Membership preview must never proxy into any local execution backend.
    if (config.membershipOnly && !(req.url === "/_codassol/health" && req.method === "GET")) {
      sendJson(res, 403, { error: "execution_not_enabled" });
      return;
    }
    try {
      if (await routeMcpRequest(req, res, config, runtime)) return;
    } catch (error) {
      sendJson(res, 502, {
        error: error?.code || "mcp_routing_failed",
        message: error instanceof Error ? error.message : String(error)
      });
      return;
    }

    if (req.url === "/_codassol/health" && req.method === "GET") {
      const backendReachable = await probeBackend(config);
      const payload = JSON.stringify({
        ok: true,
        backendReachable
      });
      res.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload),
        "cache-control": "no-store"
      });
      res.end(payload);
      return;
    }

    // A fenced DCE request must be handled by its explicit route. Never
    // fall through to the generic backend proxy without a dispatch guard.
    if (config.dceRequestGuard) {
      sendJson(res, 403, { error: "dce_route_not_enabled" });
      return;
    }
    const upstream = http.request(
      {
        host: config.backendHost,
        port: config.backendPort,
        method: req.method,
        path: req.url,
        headers: {
          ...filteredHeaders(req.headers),
          host: `${config.backendHost}:${config.backendPort}`
        },
        timeout: config.backendTimeoutMs
      },
      (upstreamRes) => {
        res.writeHead(
          upstreamRes.statusCode || 502,
          upstreamRes.statusMessage,
          filteredHeaders(upstreamRes.headers)
        );
        upstreamRes.pipe(res);
      }
    );

    upstream.once("timeout", () => {
      upstream.destroy(new Error("backend timeout"));
    });

    upstream.once("error", (error) => {
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      const payload = JSON.stringify({
        error: "backend_unavailable",
        message: "Codas Router could not reach the selected backend. No retry was attempted."
      });
      res.writeHead(502, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(payload),
        "cache-control": "no-store"
      });
      res.end(payload);
    });

    req.once("aborted", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.once("close", () => usage.close());
  return server;
}

export async function startRouter(config = loadConfig(), runtime = null) {
  const stateDir = config.stateDir || defaultStateDir();
  let release = null;
  let server = null;
  try {
    const status = runtime && !runtime.privateState?.network ? null : await networkStatus({ stateDir });
    if (config.membershipOnly && status?.mode !== "network") {
      throw new Error("Membership-only service requires existing explicit Core state");
    }
    if (status?.mode === "network") {
      if (runtime) throw new Error("Explicit Core must load fresh state after acquiring its guard");
      release = await acquireCoreProcessGuard(stateDir, status.networkId);
    } else if (runtime?.privateState?.network) {
      throw new Error("Explicit Core state does not match the configured directory");
    }
    const activeRuntime = runtime || await createRouterRuntime(config);
    // A competing explicit initializer may have won between status and init.
    if (!release && activeRuntime.privateState?.network) {
      release = await acquireCoreProcessGuard(stateDir, activeRuntime.privateState.network.networkId);
    }
    server = createRouterServer(config, activeRuntime);
    server.codasRuntime = activeRuntime;
    server.on("close", () => activeRuntime.peerMesh?.stop());
    if (release) {
      // Expose completion for orderly service shutdown/tests, but never force
      // remove a foreign or stale lock.
      server.codasCoreGuardReleased = new Promise((resolve, reject) => {
        server.once("close", () => release().then(resolve, reject));
      });
      server.codasCoreGuardReleased.catch(error => console.error("Core guard release failed:", error.message));
    }
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(config.listenPort, config.listenHost, resolve);
    });
    await activeRuntime.peerMesh?.refresh();
    activeRuntime.peerMesh?.start();
    return server;
  } catch (error) {
    if (server) {
      // Even a failed listen owns a traffic timer and close handlers.
      server.closeAllConnections();
      await new Promise(resolve => server.close(() => resolve()));
      if (server.codasCoreGuardReleased) await server.codasCoreGuardReleased;
    } else if (release) await release();
    throw error;
  }
}

const isMain = process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  const config = loadConfig();
  const server = await startRouter(config);
  console.log(
    `Codas Router listening on http://${config.listenHost}:${config.listenPort} -> http://${config.backendHost}:${config.backendPort}`
  );
  const shutdown = () => {
    server.codasRuntime.agentHub.closeStreams();
    server.codasRuntime.networkPresence?.closeAll();
    server.close(async () => {
      try { await server.codasCoreGuardReleased; process.exit(0); }
      catch { process.exit(1); }
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
