// Isolated workerd integration using actual deployed OAuth and Gateway classes.
// All identities/keys and callback URLs are disposable fixtures; outbound
// access is confined to the synthetic Access JWKS service. No WAN grants.
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHash,sign,randomBytes} from 'node:crypto';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {newNetworkIdentity} from '../../src/network-identity.js';
import {newDceOwnerSigningKeys} from '../../src/dce-journal-approval.js';

const root=fileURLToPath(new URL('../../',import.meta.url)),net=newNetworkIdentity(),owner=newDceOwnerSigningKeys(),issuer='https://dce.example.test',team='https://fixture-team.cloudflareaccess.com',redirect='https://client.example.test/callback',identity='fixture-owner',audience='a'.repeat(64),kid='fixture-issuer-key';
const signing=generateKeyPairSync('ed25519'),access=generateKeyPairSync('rsa',{modulusLength:2048}),jwk={...access.publicKey.export({format:'jwk'}),kid:'fixture-access-key',alg:'RS256',use:'sig'};
const enc=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),now=Math.floor(Date.now()/1000),unsigned=enc({alg:'RS256',kid:jwk.kid})+'.'+enc({iss:team,aud:[audience],type:'app',email:'fixture@example.test',sub:identity,iat:now,nbf:now,exp:now+600}),assertion=unsigned+'.'+sign('RSA-SHA256',Buffer.from(unsigned),access.privateKey).toString('base64url');
// Use the isolated fixture. No deployment profile is required.
const betaVars=JSON.parse(readFileSync(path.join(root,'scripts/transport-comparison/fixtures/oauth-lifetime.json'),'utf8'));
assert.deepEqual(betaVars,{DCE_OAUTH_ACCESS_TTL_SECONDS:'3600'});
const bindings={...betaVars,DCE_NETWORK_ID:net.networkId,DCE_OWNER_ID:net.ownerId,DCE_OWNER_PUBLIC_KEY:owner.publicKey,DCE_BOOTSTRAP_NODE_ID:net.coreNodeId,DCE_PUBLIC_DOMAIN:issuer,DCE_MCP_GATEWAY_ORIGIN:issuer,DCE_MCP_GATEWAY_MODE:'shared-wss-v1',DCE_OAUTH_MODE:'independent-v1',DCE_OWNER_CONSENT_MODE:'cloudflare-access-v1',DCE_NODE_TOKEN_HASHES:'{}',DCE_OAUTH_SIGNING_KEY:signing.privateKey.export({type:'pkcs8',format:'pem'}),DCE_OAUTH_KEY_ID:kid,DCE_OAUTH_OWNER_SUBJECT:identity,DCE_OWNER_ACCESS_TEAM:team,DCE_OWNER_ACCESS_AUDIENCE:audience,DCE_OWNER_ACCESS_IDENTITY:identity,DCE_OAUTH_REDIRECT_ORIGINS:JSON.stringify([new URL(redirect).origin])};
const modules=[],visited=new Set();function add(file){if(visited.has(file))return;visited.add(file);const contents=readFileSync(file,'utf8');modules.push({type:'ESModule',path:file,contents});for(const m of contents.matchAll(/(?:\bfrom\s*|\bimport\s*)['"](\.[^'"\n]+)['"]/g))add(path.resolve(path.dirname(file),m[1]));}
add(path.join(root,'deploy/cloudflare-dce/worker.js'));
const options={name:'dce-real-oauth-fixture',modules,modulesRoot:root,compatibilityDate:'2026-10-12',compatibilityFlags:['nodejs_compat'],bindings,durableObjects:{DCE_JOURNAL:{className:'CodasDceJournal',useSQLite:true},DCE_OAUTH_AUTHORITY:{className:'CodasDceOAuthAuthority',useSQLite:true}},outboundService:async req=>new URL(req.url).href===team+'/cdn-cgi/access/certs'?Response.json({keys:[jwk]}):new Response(null,{status:403}),cf:false,host:'127.0.0.1'};
const mf=new Miniflare(convertV4MiniflareOptions(options));
const get=(p,owner=false)=>mf.dispatchFetch(issuer+p,{redirect:'manual',headers:owner?{'cf-access-jwt-assertion':assertion}:{}});
const form=(p,body,owner=false)=>mf.dispatchFetch(issuer+p,{method:'POST',redirect:'manual',headers:{'content-type':'application/x-www-form-urlencoded',origin:issuer,...(owner?{'cf-access-jwt-assertion':assertion}:{})},body:new URLSearchParams(body).toString()});
const json=async(r,status,stage)=>{assert.equal(r.status,status,stage+' HTTP '+r.status);return await r.json();};
try{
  await mf.ready;
  const meta=await json(await get('/.well-known/oauth-authorization-server'),200,'metadata');assert.equal(meta.issuer,issuer);
  const {client_id}=await json(await mf.dispatchFetch(issuer+'/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'Fixture client',redirect_uris:[redirect]})}),201,'register');
  const verifier=randomBytes(32).toString('base64url'),state='fixture-state',grant={client_id,redirect_uri:redirect,response_type:'code',scope:'mcp:invoke',resource:issuer+'/mcp',state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'};
  const route='/authorize?'+new URLSearchParams({...grant,ui_locales:'zh-CN'});
  assert.equal((await get(route)).status,403);
  const page=await get(route,true);assert.equal(page.status,200,'owner consent GET');
  const proof=(await page.text()).match(/name="owner_proof" value="([A-Za-z0-9_-]{43})"/)[1];
  const approval=await form('/authorize',{...grant,owner_proof:proof,decision:'approve'},true);assert.equal(approval.status,303,'owner consent POST');
  const callback=new URL(approval.headers.get('location'));assert.equal(callback.searchParams.get('state'),state);
  const exchange={grant_type:'authorization_code',code:callback.searchParams.get('code'),client_id,redirect_uri:redirect,code_verifier:verifier,resource:issuer+'/mcp'};
  const issued=await json(await form('/token',exchange),200,'real workerd token exchange');assert.ok(issued.access_token&&issued.refresh_token);assert.equal(issued.expires_in,3600);
  const rpc=(method,params={},token=issued.access_token,id=1)=>mf.dispatchFetch(issuer+'/mcp',{method:'POST',headers:{authorization:'Bearer '+token,accept:'application/json, text/event-stream','content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',...(id===null?{}:{id}),method,params})});
  const init=await json(await rpc('initialize',{protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'Fixture client',version:'1'}}),200,'real bearer initialize');assert.equal(init.result.serverInfo.name,'codas-dce');
  assert.equal((await rpc('notifications/initialized',{},issued.access_token,null)).status,202);
  const listing=await json(await rpc('tools/list'),200,'real bearer tools/list');assert.deepEqual(listing.result.tools.map(t=>t.name),['codas_dce_status','codas_list_devices','open_workspace','read']);
  assert.equal((await rpc('tools/call',{name:'codas_dce_status',arguments:{}})).status,503);
  const refreshed=await json(await form('/token',{grant_type:'refresh_token',client_id,resource:issuer+'/mcp',refresh_token:issued.refresh_token}),200,'refresh');assert.equal(refreshed.expires_in,3600);assert.equal((await rpc('tools/list',{},refreshed.access_token)).status,200);
  assert.equal((await form('/revoke',{client_id,token:refreshed.refresh_token,token_type_hint:'refresh_token'})).status,200);assert.equal((await rpc('tools/list',{},refreshed.access_token)).status,200);assert.equal((await rpc('tools/call',{name:'codas_dce_status',arguments:{}},refreshed.access_token)).status,401);
  console.log(JSON.stringify({result:'PASS',checks:['actual-worker-oauth-authority','RSA-access-signature','Ed25519-issuance-and-verification','SQLite-grants','DCR','explicit-owner-consent-fixture','PKCE-token','MCP-init','tools-list-with-no-core','refresh','revocation'],limits:'isolated synthetic identity and mocked JWKS; no live authorization or ChatGPT tool mounting'}));
}finally{await mf.dispose();}
