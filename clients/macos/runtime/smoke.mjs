import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { startManagedBackend } from './managed-backend.mjs';
import { DevSpaceLocalOAuth } from './router/src/devspace-local-auth.js';
import { parseMcpResponseBody } from './router/src/mcp-routing.js';

const parent=await mkdtemp(path.join(await realpath(os.tmpdir()),'codas-mac-smoke-'));
const fixture=await realpath(parent);
const marker='codas-backend-'+randomUUID();
let child;
try {
  await writeFile(path.join(fixture,'marker.txt'),marker,{flag:'wx',mode:0o600});
  const reservation=createServer();
  await new Promise(resolve=>reservation.listen(0,'127.0.0.1',resolve));
  const port=reservation.address().port;
  await new Promise(resolve=>reservation.close(resolve));
  child=await startManagedBackend({stateDir:path.join(fixture,'service-data'),root:fixture,port});
  const baseUrl='http://127.0.0.1:'+port;
  const direct=await fetch(baseUrl+'/mcp',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:0,method:'ping'}),signal:AbortSignal.timeout(3000)});
  assert.equal(direct.status,401,'the bundled backend must reject anonymous MCP commands');
  const oauth=new DevSpaceLocalOAuth({baseUrl,ownerTokenPath:child.authFile});
  const headers={accept:'application/json, text/event-stream','content-type':'application/json','mcp-protocol-version':'2025-03-26'};
  let seq=0;
  async function call(method,params,notification=false) {
    const id=++seq;
    const response=await oauth.authorizedFetch('/mcp',{method:'POST',headers,redirect:'error',
      signal:AbortSignal.timeout(10000),
      body:JSON.stringify({jsonrpc:'2.0',...(notification?{}:{id}),method,params})});
    assert.ok(response.ok,'embedded backend rejected '+method+' with HTTP '+response.status);
    if (notification) return;
    const body=parseMcpResponseBody(response.headers.get('content-type'),Buffer.from(await response.arrayBuffer()));
    const result=Array.isArray(body)?body.find(row=>row.id===id):body;
    assert.equal(result?.id,id);
    assert.ok(result.result&&!result.error&&!result.result.isError,'embedded backend failed '+method);
    return result.result;
  }
  await call('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'codas-mac-smoke',version:'1'}});
  await call('notifications/initialized',{},true);
  const opened=await call('tools/call',{name:'open_workspace',arguments:{path:fixture,mode:'checkout'}});
  const data=opened.structuredContent??JSON.parse(opened.content[0].text);
  assert.equal(data.root,fixture);
  const read=await call('tools/call',{name:'read',arguments:{workspace_id:data.workspace_id,path:'marker.txt'}});
  assert.ok(JSON.stringify(read).includes(marker),'the bundled backend did not return the expected file content');
  console.log('PASS bundled DevSpace start, anonymous denial, local OAuth, workspace open and exact file read');
} finally {
  await child?.close();
  await rm(parent,{recursive:true,force:true});
}
