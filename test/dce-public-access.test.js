import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {generateKeyPairSync,sign,randomBytes} from 'node:crypto';
import {createRouterServer} from '../src/server.js';
import {createPublicMcpAccess} from '../src/dce-public-mcp-access.js';

test('shared public OAuth works on either fenced Router with independent local credentials and unchanged scope',async t=>{
  const issuer='https://fixture.example.test',kid='fixture-key-1',keys=generateKeyPairSync('ed25519');
  let now=Date.now(),revoked=[],stale=false,leader=0,seen=[];
  const mint=(scope='mcp:invoke')=>{const at=Math.floor(now/1000),jti=randomBytes(24).toString('base64url');const part=x=>Buffer.from(JSON.stringify(x)).toString('base64url');const data=part({alg:'EdDSA',typ:'at+jwt',kid})+'.'+part({iss:issuer,aud:issuer+'/mcp',sub:'fixture-owner',jti,iat:at,nbf:at,exp:at+600,scope});return {jti,token:data+'.'+sign(null,Buffer.from(data),keys.privateKey).toString('base64url')};};
  const servers=[];t.after(async()=>{for(const s of servers){s.closeAllConnections();await new Promise(r=>s.close(r));}});
  async function listen(s){await new Promise((resolve,reject)=>{s.once('error',reject);s.listen(0,'127.0.0.1',resolve);});servers.push(s);return s.address().port;}
  const ports=[];
  for(let id=0;id<2;id++){
    const local='fixture-local-'+id;
    const backend=await listen(http.createServer(async(req,res)=>{assert.equal(req.headers.authorization,'Bearer '+local);assert.equal(req.headers.cookie,undefined);let body='';for await(const c of req)body+=c;seen.push(id);res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id:JSON.parse(body).id,result:{ok:true}}));}));
    const publicAccess=createPublicMcpAccess({issuer,trustedKeys:new Map([[kid,keys.publicKey]]),allowedSubjects:new Set(['fixture-owner']),now:()=>now,revocationReader:async()=>({updatedAt:stale?now-600000:now,revokedJtis:revoked})});
    const cfg={listenHost:'127.0.0.1',backendHost:'127.0.0.1',backendPort:backend,backendTimeoutMs:1000,dceRequestGuard:async()=>leader===id,dcePublicAccess:publicAccess,dceLocalAccessToken:async()=>local,dceAuthorizePayload:async p=>p?.jsonrpc==='2.0'&&p.method==='ping'};
    assert.throws(()=>createRouterServer({...cfg,dceLocalAccessToken:undefined},{localDeviceId:'local'}),/Complete fenced/);
    ports.push(await listen(createRouterServer(cfg,{localDeviceId:'local'})));
  }
  const valid=mint();
  const call=async(id,token=valid.token,method='ping')=>(await fetch('http://127.0.0.1:'+ports[id]+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json',cookie:'untrusted=fixture'},body:JSON.stringify({jsonrpc:'2.0',id:1,method})})).status;
  assert.equal(await call(0,'legacy-local-token'),401);assert.equal(await call(0,mint('other').token),401);assert.equal(await call(0,valid.token,'tools/call'),403);
  assert.equal(await call(0),200);assert.equal(await call(1),503);leader=1;assert.equal(await call(0),503);assert.equal(await call(1),200);
  revoked=[valid.jti];assert.equal(await call(1),401);revoked=[];stale=true;assert.equal(await call(1),503);assert.deepEqual(seen,[0,1]);
});
