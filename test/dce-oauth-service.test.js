import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,createHash,sign} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {mkdtemp,rm} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createDceOAuthService} from '../src/dce-oauth-service.js';
import {createPublicMcpAccess,createOnlineTokenStatusReader} from '../src/dce-public-mcp-access.js';
import {createDceOAuthSqlStore} from '../src/dce-oauth-sql-store.js';
import {createDceOwnerAccess,createDceOwnerCheck,checkDceAccessContext,checkDcePublicKeys} from '../src/dce-owner-access.js';

for(const variant of ['normal','desktop','plugin'])test('PKCE and rotation after reopen '+variant,async t=>{
  const desktop=variant==='desktop',plugin=variant==='plugin';
  const issuer='https://codas.example.test',redirect=desktop?'http://127.0.0.1:49169/callback':plugin?'https://chatgpt.com/callback':'https://client.example.test/callback',subject='fixture-owner',keyId='fixture-issuer-key';
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const directory=await mkdtemp(path.join(os.tmpdir(),'codas-issuer-'));let db,authority;
  let selects=0;
  function reopen(){db?.close();db=new DatabaseSync(path.join(directory,'oauth.sqlite'));authority=createDceOAuthSqlStore({sql:{exec:(sql,...args)=>{if(/^SELECT /i.test(sql))selects++;const statement=db.prepare(sql);return /^SELECT /i.test(sql)?statement.all(...args):statement.run(...args)&&[];}},transactionSync:fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}});}
  reopen();t.after(async()=>{db.close();await rm(directory,{recursive:true,force:true});});
  let now=Date.now(),reachable=true;
  const team='https://fixture-team.cloudflareaccess.com',audience='a'.repeat(64),identity='fixture-user';
  const pair=generateKeyPairSync('rsa',{modulusLength:2048});
  const jwk={...pair.publicKey.export({format:'jwk'}),kid:'fixture-key',alg:'RS256',use:'sig'};
  const jwt=(claims={},key=pair.privateKey)=>{const encode=x=>Buffer.from(JSON.stringify(x)).toString('base64url'),seconds=Math.floor(now/1000);const message=encode({alg:'RS256',kid:jwk.kid})+'.'+encode({iss:team,aud:[audience],type:'app',email:'fixture@example.test',sub:identity,iat:seconds,nbf:seconds,exp:seconds+600,...claims});return message+'.'+sign('RSA-SHA256',Buffer.from(message),key).toString('base64url');};
  const authenticateOwner=createDceOwnerAccess({teamDomain:team,audience,ownerIdentity:identity,clock:()=>now,fetchFn:async(url,options)=>{assert.equal(url,team+'/cdn-cgi/access/certs');assert.equal(options.redirect,'manual');return Response.json({keys:[jwk]});}});
  assert.deepEqual(await checkDcePublicKeys(team,async()=>Response.json({keys:[jwk]})),{public_keys_ready:true});
  assert.deepEqual(await checkDcePublicKeys(team,async()=>{throw Error('offline');}),{public_keys_ready:false,stage:'jwks_fetch_failed'});
  assert.deepEqual(await checkDcePublicKeys(team,async()=>new Response(null,{status:403})),{public_keys_ready:false,stage:'jwks_http_error'});
  assert.deepEqual(await checkDcePublicKeys(team,async(_url,options)=>{assert.equal(options.redirect,'manual');return new Response(null,{status:302,headers:{location:'https://untrusted.example.test/keys'}});}),{public_keys_ready:false,stage:'jwks_http_error'});
  assert.deepEqual(await checkDcePublicKeys(team,async()=>Response.json({keys:[]})),{public_keys_ready:false,stage:'jwks_keys_missing'});
  const make=()=>createDceOAuthService({accessTtlSeconds:plugin?3600:undefined,desktop:desktop||plugin,issuer,keyId,privateKey,ownerSubject:subject,redirectOrigins:['https://client.example.test','https://chatgpt.com'],authority,clock:()=>now,authenticateOwner});
  let service=make();
  const get=(path,assertion)=>service(new Request(issuer+path,{headers:assertion?{'cf-access-jwt-assertion':assertion}:{}}));
  const form=(path,values,origin=issuer,assertion)=>service(new Request(issuer+path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded',origin,...(assertion?{'cf-access-jwt-assertion':assertion}:{})},body:new URLSearchParams(values)}));
  const register=uri=>service(new Request(issuer+'/register',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({client_name:'Fixture',redirect_uris:[uri]})}));
  assert.equal((await get('/.well-known/oauth-authorization-server')).status,200);
  assert.equal((await register('https://untrusted.example.test/callback')).status,400);
  const registered=await register(redirect);assert.equal(registered.status,desktop?400:201);
  const client_id=desktop?'codas-mac-desktop-v1':(await registered.json()).client_id;
  const verifier='v'.repeat(64),challenge=createHash('sha256').update(verifier).digest('base64url');
  const request={client_id,redirect_uri:redirect,response_type:'code',scope:'mcp:invoke',resource:issuer+'/mcp',state:'fixture-state',code_challenge:challenge,code_challenge_method:'S256'};
  const authorizationPath='/authorize?'+new URLSearchParams(request);
  const assertion=jwt();
  const check=createDceOwnerCheck({authenticateOwner});
  const probe=(token,method='GET',path='/authorize?check=identity')=>check(new Request(issuer+path,{method,headers:token?{'cf-access-jwt-assertion':token}:{}}));
  assert.equal((await probe()).status,403);
  assert.equal((await probe(jwt({sub:'other'}))).status,403);
  assert.equal((await probe(assertion,'POST')).status,404);
  const extraQuery=await probe(assertion,'GET','/authorize?check=identity&scope=mcp:invoke');assert.equal(extraQuery.status,200);assert.equal((await extraQuery.json()).execution_enabled,false);
  const checked=await probe(assertion);assert.equal(checked.status,200);assert.deepEqual(await checked.json(),{owner_verified:true,access_verified:false,oauth_enabled:false,execution_enabled:false,check_version:3});
  const access={aud:audience,getIdentity:async()=>({user_uuid:identity,email:'fixture@example.test',service_token_status:false})};
  assert.equal(await checkDceAccessContext(access,{audience,ownerIdentity:identity}),true);
  assert.equal(await checkDceAccessContext(access,{audience:'other',ownerIdentity:identity}),false);
  assert.equal(await checkDceAccessContext(access,{audience,ownerIdentity:'other'}),false);
  const nativeOnly=createDceOwnerCheck({authenticateOwner:async()=>null,checkProviderIdentity:()=>checkDceAccessContext(access,{audience,ownerIdentity:identity})});
  const rejected=await nativeOnly(new Request(issuer+'/authorize'));assert.equal(rejected.status,403);assert.deepEqual(await rejected.json(),{owner_verified:false,access_verified:true,error:'jwt_validation_rejected',check_version:3});
  assert.equal((await probe(assertion,'GET','/authorize')).status,200);
  assert.equal((await probe(undefined,'GET','/authorize')).status,403);
  assert.equal((await probe(assertion,'POST','/authorize')).status,404);
  assert.equal((await get(authorizationPath)).status,403);
  for(const bad of [jwt({sub:'other'}),jwt({aud:['other']}),jwt({iss:'https://other.cloudflareaccess.com'}),jwt({type:'org'}),jwt({exp:Math.floor(now/1000)-1}),jwt({},generateKeyPairSync('rsa',{modulusLength:2048}).privateKey)])assert.equal((await get(authorizationPath,bad)).status,403);
  for(const suffix of ['&ui_locales=zh-CN&ui_locales=en','&ui_locales=%3Cscript%3E','&unexpected=1','&ui_locales=zh-CN&scope=other'])assert.equal((await get(authorizationPath+suffix,assertion)).status,400);
  assert.equal((await get(authorizationPath+'&ui_locales=zh-CN')).status,403);
  const page=await get(authorizationPath+'&ui_locales=zh-CN',assertion);assert.equal(page.status,200);
  assert.equal(page.headers.get('referrer-policy'),'strict-origin');
  assert.equal(page.headers.get('content-security-policy'),`default-src 'none'; form-action 'self' ${new URL(redirect).origin}; base-uri 'none'; frame-ancestors 'none'`);
  // Reconstruct exactly the fields served by the synthetic consent form,
  // rather than passing a separately constructed authorization request.
  const html=await page.text(),hidden=Object.fromEntries([...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(m=>[m[1],m[2].replaceAll('&amp;','&').replaceAll('&quot;','"').replaceAll('&#39;',"'").replaceAll('&lt;','<').replaceAll('&gt;','>')]));
  const {owner_proof:proof,...formGrant}=hidden;assert.match(proof,/^[A-Za-z0-9_-]{43}$/);assert.deepEqual(formGrant,request);assert.match(html,/<form method="post" action="\/authorize">/);
  const approval={...hidden,decision:'approve'};
  assert.equal((await form('/authorize',approval)).status,403);
  assert.equal((await form('/authorize',approval,'https://untrusted.example.test',assertion)).status,400);
  const nullOrigin=await form('/authorize',approval,'null',assertion);assert.equal(nullOrigin.status,400);assert.match((await nullOrigin.json()).error_description,/origin verification failed/);
  assert.equal((await form('/authorize',{...approval,state:'tampered'},issuer,assertion)).status,403);
  reopen();service=make();
  const auth=await form('/authorize',approval,issuer,assertion);assert.equal(auth.status,303);assert.equal(auth.headers.get('referrer-policy'),'no-referrer');const callback=new URL(auth.headers.get('location'));assert.equal(callback.origin+callback.pathname,redirect);assert.equal(callback.searchParams.get('state'),request.state);const code=callback.searchParams.get('code');assert.ok(code);
  assert.equal((await form('/authorize',approval,issuer,assertion)).status,403);
  reopen();service=make(); // new independent service instance, persisted records
  const exchange={grant_type:'authorization_code',code,client_id,redirect_uri:redirect,code_verifier:verifier,resource:issuer+'/mcp'};
  const tokenResponse=await form('/token',exchange);assert.equal(tokenResponse.status,200);const issued=await tokenResponse.json();
  const lifetime=plugin?3600:600;
  function checkLifetime(tokens){
    const jwt=JSON.parse(Buffer.from(tokens.access_token.split('.')[1],'base64url'));
    assert.equal(tokens.expires_in,lifetime);
    assert.equal(jwt.exp-jwt.iat,lifetime);
  }
  checkLifetime(issued);
  assert.equal((await form('/token',exchange)).status,400);
  const fetchFn=async(url,options)=>{assert.equal(url,issuer+'/oauth/token-status');assert.equal(options.redirect,'error');if(!reachable)throw Error('issuer offline');return service(new Request(url,options));};
  const router=()=>createPublicMcpAccess({issuer,trustedKeys:new Map([[keyId,publicKey]]),allowedSubjects:new Set([subject]),now:()=>now,statusReader:createOnlineTokenStatusReader({issuer,fetchFn})});
  const mac=router(),windows=router();
  assert.equal((await mac.authorize(issued.access_token)).subject,subject);assert.equal((await windows.authorize(issued.access_token)).subject,subject);
  assert.throws(()=>mac.authenticate(issued.access_token),{code:'revocation_store_unavailable'});
  reachable=false;await assert.rejects(windows.authorize(issued.access_token),{code:'revocation_store_unavailable'});reachable=true;
  const statusFor=async (token,path='/internal/tpn-status')=>(await service(new Request(issuer+path,{method:'POST',headers:{authorization:'Bearer '+token}}))).json();
  assert.equal((await statusFor(issued.access_token)).desktopClient,plugin?false:desktop||undefined);
  if(plugin){
    selects=0;
    assert.equal((await statusFor(issued.access_token)).connectorClient,true);
    assert.equal(selects,1,'one status snapshot per plugin status check');
    assert.equal((await statusFor(issued.access_token)).connectorClient,true);
    assert.equal(selects,2,'a second request must revalidate');
    assert.deepEqual(await statusFor('invalid'),{active:false});
    assert.equal(selects,2,'a bad signature must not reach the database');
    // The response must not borrow an earlier authorization decision.
    const read=authority.readStatus;
    try {
      authority.readStatus=()=>{throw Error('fixture store offline');};
      assert.deepEqual(await statusFor(issued.access_token),{error:'temporarily_unavailable'});
      authority.readStatus=()=>{
        const states=read(),refresh=states.get('refresh');
        refresh.duplicate={...Object.values(refresh)[0]};
        return states;
      };
      assert.deepEqual(await statusFor(issued.access_token),{active:false});
      authority.readStatus=()=>{
        const states=read();
        states.get('clients')[client_id].redirect_uris=['https://client.example.test/callback'];
        return states;
      };
      assert.equal((await statusFor(issued.access_token)).connectorClient,false);
      authority.readStatus=()=>{
        const states=read();
        Object.values(states.get('refresh'))[0].expiresAt=now;
        return states;
      };
      assert.deepEqual(await statusFor(issued.access_token),{active:false});
    } finally {
      authority.readStatus=read;
    }
  }
  const first=(await statusFor(issued.access_token)).affinity;
  assert.match(first,/^[a-f0-9]{64}$/);
  assert.equal((await statusFor(issued.access_token,'/oauth/token-status')).affinity,undefined);
  const rotate={grant_type:'refresh_token',client_id,resource:issuer+'/mcp',refresh_token:issued.refresh_token};
  reopen();service=make();const refreshed=await form('/token',rotate);assert.equal(refreshed.status,200);const next=await refreshed.json();checkLifetime(next);
  assert.equal((await statusFor(next.access_token)).affinity,first);
  {
    const before=now;
    now+=(lifetime-1)*1000;
    assert.equal((await statusFor(issued.access_token)).affinity,first);
    now+=1000;
    assert.deepEqual(await statusFor(issued.access_token),{active:false});
    now=before;
  }
  assert.equal((await windows.authorize(next.access_token)).subject,subject);
  assert.equal((await form('/token',rotate)).status,400); // replay revokes entire family
  assert.deepEqual(await statusFor(next.access_token),{active:false});
  for(const r of [mac,windows])for(const token of [issued.access_token,next.access_token])await assert.rejects(r.authorize(token),{code:'invalid_token'});
  assert.equal((await form('/token',{...rotate,refresh_token:next.refresh_token})).status,400);
  const persisted=JSON.stringify(db.prepare('SELECT value FROM oauth_state').all());for(const secret of [assertion,proof,code,issued.refresh_token,next.refresh_token,issued.access_token,next.access_token])assert.equal(persisted.includes(secret),false);
});
