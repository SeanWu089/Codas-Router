import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

export const memberPath = '/_codassol/network/member';
export const protocol = '2025-03-26';

export function httpsOrigin(value) {
  if (typeof value !== 'string') throw Error('A configured HTTPS origin is required');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('Expected a bare HTTPS origin');
  }
  return url.origin;
}
const tool = { name: 'dce_core_readiness', description: 'Read the live DCE Core identity and epoch.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } };

export async function startMcpProbe({ config, pins, label, membershipOrigin, memberToken }) {
  if (!/^[a-f0-9]{64}$/.test(config.tokenHash) || !Number.isSafeInteger(config.expiresAt) || config.expiresAt <= Date.now()) throw Error('Expired or invalid test probe config');
  const trustedMac = httpsOrigin(config.macOrigin);
  if (trustedMac === httpsOrigin(config.wpcOrigin)) throw Error('Probe origins must be distinct');
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) throw Error('Invalid loopback probe port');
  const expectedHash = Buffer.from(config.tokenHash, 'hex');
  const respond = (res, status, value) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(value === undefined ? '' : JSON.stringify(value));
  };

  async function localProof() {
    const r = await fetch(membershipOrigin + memberPath, {
      headers: { Authorization: 'Bearer ' + memberToken }, redirect: 'error', signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) return null;
    const proof = await r.json();
    if (proof.coreNodeId !== pins.nodes[label].nodeId || proof.digest !== pins.revisionDigest || proof.revision !== 1 || proof.executionEnabled !== false || !Number.isSafeInteger(proof.coreEpoch) || proof.coreEpoch < 1) return null;
    return { device: label, epoch: proof.coreEpoch, revision: proof.revision, executionEnabled: false };
  }

  async function macProof(token) {
    const r = await fetch(trustedMac + memberPath, {
      headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) return null;
    const proof = await r.json();
    return proof.device === 'Mac' && proof.revision === 1 && proof.executionEnabled === false && Number.isSafeInteger(proof.epoch) && proof.epoch > 0 ? proof : null;
  }

  const server = createServer({ requestTimeout: 6000, headersTimeout: 5000 }, async (req, res) => {
    if (req.url !== memberPath) return respond(res, 404, { error: 'not_found' });
    const token = /^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization ?? '')?.[1];
    if (Date.now() >= config.expiresAt || !token || !timingSafeEqual(createHash('sha256').update(token).digest(), expectedHash)) return respond(res, 401, { error: 'invalid_probe_credential' });
    try {
      if (req.method === 'GET') {
        const proof = await localProof();
        return proof ? respond(res, 200, proof) : respond(res, 503, { error: 'no_live_core' });
      }
      if (label !== 'WPC' || req.method !== 'POST') return respond(res, 405, { error: 'method_not_allowed' });
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 4096) return respond(res, 413, { error: 'request_too_large' });
      }
      let rpc;
      try { rpc = JSON.parse(body); } catch { return respond(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }); }
      if (rpc?.jsonrpc !== '2.0' || typeof rpc.method !== 'string') return respond(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
      if (rpc.method === 'notifications/initialized' && rpc.id === undefined) return respond(res, 202);
      if (!['number', 'string'].includes(typeof rpc.id)) return respond(res, 400, { error: 'request_id_required' });
      const result = value => respond(res, 200, { jsonrpc: '2.0', id: rpc.id, result: value });
      const error = (code, message) => respond(res, 200, { jsonrpc: '2.0', id: rpc.id, error: { code, message } });
      if (rpc.method === 'initialize') return result({ protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: 'codas-dce-readonly-probe', version: '1' } });
      if (rpc.method === 'tools/list') return result({ tools: [tool] });
      if (rpc.method !== 'tools/call' || rpc.params?.name !== tool.name) return error(-32601, 'Read-only probe only');
      const args = rpc.params.arguments ?? {};
      if (!args || Array.isArray(args) || typeof args !== 'object' || Object.keys(args).length) return error(-32602, 'No arguments expected');
      const receipts = (await Promise.all([localProof().catch(() => null), macProof(token).catch(() => null)])).filter(Boolean);
      if (receipts.length !== 1) return error(-32010, 'Exactly one live Core proof required');
      return result({ content: [{ type: 'text', text: JSON.stringify(receipts[0]) }] });
    } catch {
      if (!res.headersSent) respond(res, 503, { error: 'probe_unavailable' });
    }
  });
  server.maxConnections = 12;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  return () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
}
