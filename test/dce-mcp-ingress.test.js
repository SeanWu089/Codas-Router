import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
import {createDceElectionState,applyDceElectionAction} from '../src/dce-election.js';
import {classifyDceCoreFailure,selectDceMcpIngress,createDceMcpIngress} from '../src/dce-mcp-ingress.js';

test('stable ingress selects only the live acknowledged Core and never retries an ambiguous request',async()=>{
  const n=newNetworkIdentity(),a=n.coreNodeId,b=newNodeId(),publicOrigin='https://mcp.example.test';
  const origins={[a]:'https://mac.example.test',[b]:'https://wpc.example.test'};
  const hash=x=>createHash('sha256').update(x).digest('hex');
  const ledger={version:2,networkId:n.networkId,ownerId:n.ownerId,revision:1,nodes:[a,b].map((nodeId,i)=>({nodeId,label:'Synthetic '+i,platform:i?'win32':'darwin',credentialHash:randomBytes(32).toString('base64url'),coreAllowed:true,revoked:false}))};
  let election=createDceElectionState({ledger,domain:publicOrigin,durability:'journal'}),now=1000000;
  const coordinates={networkId:n.networkId,ownerId:n.ownerId,revision:1,digest:election.manifest.digest};
  const act=(actor,action,payload={})=>{const token=randomBytes(32).toString('hex'),r=applyDceElectionAction({state:election,actor,action,payload,now,newToken:token,newTokenHash:hash(token)});election=r.state;return r.result;};
  for(const id of [a,b])assert.equal(act(id,'ack',{...coordinates,durable:true}),true);
  const route=()=>selectDceMcpIngress({state:{election},networkId:n.networkId,ownerId:n.ownerId,origins,publicOrigin,now});
  assert.equal(route(),null);assert.equal(act(a,'acquire',{...coordinates,observedEpoch:0}).epoch,1);
  let calls=[],fail=false,redirect=false;
  const options={publicOrigin,readRoute:async()=>route(),sharedIssuerVerified:true,fetchFn:async(url,opts)=>{calls.push(url);assert.equal(opts.redirect,'manual');assert.equal(opts.headers.get('authorization'),'Bearer synthetic-fixture');assert.equal(opts.headers.has('x-codas-core'),false);assert.equal(opts.headers.has('cookie'),false);if(fail)throw Error('ambiguous upstream');if(redirect)return new Response(null,{status:302,headers:{location:'https://untrusted.example.test'}});return new Response('event: message\ndata: {}\n\n',{headers:{'content-type':'text/event-stream','set-cookie':'private=fixture'}});}};
  assert.throws(()=>createDceMcpIngress({...options,sharedIssuerVerified:false}),/shared public issuer/);
  const gateway=createDceMcpIngress(options);
  const call=(auth='Bearer synthetic-fixture')=>gateway(new Request(publicOrigin+'/mcp',{method:'POST',headers:{authorization:auth,'content-type':'application/json','x-codas-core':'spoofed',cookie:'untrusted=fixture'},body:'{}'}));
  const discovery=await gateway(new Request(publicOrigin+'/.well-known/oauth-protected-resource/mcp'));
  assert.equal(discovery.status,200);
  assert.deepEqual(await discovery.json(),{resource:publicOrigin+'/mcp',authorization_servers:[publicOrigin],bearer_methods_supported:['header'],scopes_supported:['mcp:invoke']});
  const denied=await call('');assert.equal(denied.status,401);assert.equal(denied.headers.get('www-authenticate'),'Bearer resource_metadata="'+publicOrigin+'/.well-known/oauth-protected-resource"');assert.equal(calls.length,0);
  let r=await call();assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),'text/event-stream');assert.equal(r.headers.has('set-cookie'),false);assert.equal(await r.text(),'event: message\ndata: {}\n\n');assert.deepEqual(calls,[origins[a]+'/mcp']);
  now+=31000;assert.equal((await call()).status,503);assert.equal(calls.length,1);
  assert.equal(act(b,'acquire',{...coordinates,observedEpoch:1}).epoch,2);assert.equal((await call()).status,200);assert.equal(calls.at(-1),origins[b]+'/mcp');
  assert.equal(act(a,'acquire',{...coordinates,observedEpoch:2}),null);assert.equal(route().nodeId,b);
  fail=true;r=await call();assert.equal(r.status,502);assert.equal((await r.json()).error,'upstream_outcome_unknown');assert.equal(r.headers.has('retry-after'),false);assert.equal(calls.length,3);fail=false;redirect=true;r=await call();assert.equal(r.status,502);assert.equal((await r.json()).error,'upstream_outcome_unknown');assert.equal(calls.length,4);redirect=false;
  now+=31000;r=await call();assert.equal(r.status,503);assert.equal((await r.json()).error,'core_authority_unavailable');assert.equal(calls.length,4);
  assert.equal(act(a,'acquire',{...coordinates,observedEpoch:2}).epoch,3);assert.equal((await call()).status,200);assert.equal(calls.at(-1),origins[a]+'/mcp');
  assert.equal(selectDceMcpIngress({state:{election},networkId:n.networkId,ownerId:n.ownerId,origins:{[b]:origins[b]},publicOrigin,now}),null);
  assert.equal(selectDceMcpIngress({state:{election},networkId:n.networkId,ownerId:n.ownerId,origins:{[a]:publicOrigin},publicOrigin,now}),null);
  election={...election,pending:{}};assert.equal((await call()).status,503);assert.equal(calls.length,5);
});


test('Core 503 diagnostics keep only fixed categories and preserve the original response',async()=>{
  for (const [body,code] of [
    [{error:'authorization_state_unavailable'},'authorization_state_unavailable'],
    [{error:'core_authority_unavailable'},'core_authority_unavailable'],
    [{error:'local_busy'},'local_busy'],
    [{error:'private fixture detail'},'other'],
    [{error:['local_busy']},'other'],
    [{error:'local_busy',detail:'x'.repeat(10000)},'other']
  ]) {
    const response=Response.json(body,{status:503});
    assert.equal(await classifyDceCoreFailure(response),code);
    assert.deepEqual(await response.json(),body);
  }
  const bad=new Response('{',{status:503,headers:{'content-type':'application/json'}});
  assert.equal(await classifyDceCoreFailure(bad),'other');
  assert.equal(await bad.text(),'{');
  const ok=Response.json({error:'local_busy'});
  assert.equal(await classifyDceCoreFailure(ok),undefined);
  assert.equal(ok.bodyUsed,false);
});
