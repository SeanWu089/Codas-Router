import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { httpsOrigin, memberPath, protocol } from './probe.mjs';

const [pinFile, tokenFile, macStopFile, receiptFile, ...extra] = process.argv.slice(2);
assert.ok(pinFile && tokenFile && macStopFile && receiptFile && !extra.length,
  'Usage: node client.mjs <pins.json> <short-lived-token-file> <unused-mac-stop-file> <unused-receipt-file>');
assert.ok(!existsSync(macStopFile) && !existsSync(receiptFile), 'Use unused stop and receipt files');
const { mcpTest } = JSON.parse(readFileSync(pinFile, 'utf8'));
const token = readFileSync(tokenFile, 'utf8').trim();
assert.ok(/^[a-f0-9]{64}$/.test(token));
assert.ok(Number.isSafeInteger(mcpTest.expiresAt) && mcpTest.expiresAt > Date.now());
assert.equal(createHash('sha256').update(token).digest('hex'), mcpTest.tokenHash);
const origin = httpsOrigin(mcpTest.wpcOrigin);
const url = origin + memberPath;
let sequence = 0;
async function rpc(method, params, notification = false) {
  const id = ++sequence;
  const r = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(14000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': protocol },
    body: JSON.stringify({ jsonrpc: '2.0', ...(notification ? {} : { id }), method, params }),
  });
  if (notification) { assert.equal(r.status, 202); return; }
  if (!r.ok) throw Error(`MCP probe HTTP ${r.status}`);
  const v = await r.json();
  assert.equal(v.id, id);
  if (v.error) throw Error(`MCP probe JSON-RPC ${v.error.code}`);
  return v.result;
}
async function readiness() {
  const v = await rpc('tools/call', { name: 'dce_core_readiness', arguments: {} });
  return JSON.parse(v.content[0].text);
}
async function waitFor(device, budgetMs) {
  const end = Date.now() + budgetMs;
  while (Date.now() < end) {
    const v = await readiness().catch(() => null);
    if (v?.device === device && v.revision === 1 && v.executionEnabled === false) return v;
    await delay(1200);
  }
  throw Error(`MCP read-only tool did not obtain a receipt from ${device}`);
}

const [anonymous, root] = await Promise.all([
  fetch(url,{redirect:'error',signal:AbortSignal.timeout(8000)}),
  fetch(origin+'/',{redirect:'error',signal:AbortSignal.timeout(8000)}),
]);
assert.equal(anonymous.status, 401);
assert.equal(root.status, 404);
const init=await rpc('initialize',{protocolVersion:protocol,capabilities:{},clientInfo:{name:'codas-failover-check',version:'1'}});
assert.equal(init.protocolVersion,protocol);
await rpc('notifications/initialized',{},true);
const list=await rpc('tools/list',{});
assert.deepEqual(list.tools.map(x=>x.name),['dce_core_readiness']);
const before=await waitFor('Mac',35000);
console.log(JSON.stringify({event:'same-mcp-client-before-stop',proof:before}));
writeFileSync(macStopFile,'authorized parallel DCE stop\n',{flag:'wx'});
const started=Date.now();
const after=await waitFor('WPC',75000);
assert.equal(after.epoch,before.epoch+1);
console.log(JSON.stringify({event:'same-mcp-client-after-takeover',before,after,elapsedMs:Date.now()-started,clientReinitialized:false,anonymousDenied:true,unrelatedPathDenied:true}));
writeFileSync(receiptFile,JSON.stringify({before,after,elapsedMs:Date.now()-started,clientReinitialized:false},null,2)+'\n',{flag:'wx'});
