import {createPublicKey,createHash,randomBytes} from 'node:crypto';
import {PublicOAuthPkceGrants} from './ingress/public-oauth-pkce.js';
import {RefreshTokenRotation} from './ingress/refresh-token-rotation.js';
import {OAuthDynamicClients,normalizePublicClientMetadata} from './ingress/oauth-dynamic-clients.js';
import {createPublicMcpAccess} from './dce-public-mcp-access.js';

const headers={'cache-control':'no-store',pragma:'no-cache','referrer-policy':'no-referrer','x-content-type-options':'nosniff'};
const json=(value,status=200)=>Response.json(value,{status,headers});
const fields=['client_id','redirect_uri','response_type','scope','code_challenge','code_challenge_method','resource','state'];
const esc=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fail=()=>Object.assign(Error('Invalid request'),{code:'invalid_request'});
async function body(request,type){
  if(request.headers.get('content-type')?.split(';')[0].trim()!==type)throw fail();
  const reader=request.body?.getReader();if(!reader)throw fail();
  let bytes=0,raw='';const d=new TextDecoder();
  try{for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>8192)throw fail();raw+=d.decode(value,{stream:true});}return raw+d.decode();}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
function params(value,allowed){const p=new URLSearchParams(value),seen=new Set();for(const [k,v] of p){if(seen.has(k)||!allowed.includes(k)||v.length>2048)throw fail();seen.add(k);}return p;}

// This issuer is intentionally independent of Core and its private backend
// credentials. The caller MUST supply an authenticated, explicitly approving
// owner-consent adapter; no default approval or public approval-code minting.
// All stores must be durable and serialized by the independent authority.
export function createDceOAuthService({issuer,keyId,privateKey,ownerSubject,authenticateOwner,authority,redirectOrigins,desktop=false,accessTtlSeconds=600,clock=Date.now}={}){
  if(typeof authority!=='function'||typeof authenticateOwner!=='function'||typeof ownerSubject!=='string'||!ownerSubject.trim()||!Array.isArray(redirectOrigins)||!redirectOrigins.length)throw Error('Explicit independent OAuth owner approval and stores required');
  const redirects=new Set(redirectOrigins.map(value=>{const u=new URL(value);if(u.origin!==value||u.protocol!=='https:'||u.username||u.password)throw Error('Pinned HTTPS callback origin required');return u.origin;}));
  const refresh=new RefreshTokenRotation({authority:authority('refresh'),clock});
  const clients=new OAuthDynamicClients({authority:authority('clients'),clock});
  const desktopId='codas-mac-desktop-v1',desktopCallback='http://127.0.0.1:49169/callback';
  const registeredClients=desktop?new Map([[desktopId,[desktopCallback]]]):new Map();
  const oauth=new PublicOAuthPkceGrants({accessTtlSeconds,issuer,keyId,privateKey,registeredClients,clock,refreshRotation:refresh,dynamicClientRegistry:clients,codeAuthority:authority('codes'),accessAuthority:authority('access')});
  const verifier = {issuer:oauth.issuer,trustedKeys:new Map([[keyId,createPublicKey(privateKey)]]),allowedSubjects:new Set([ownerSubject]),now:clock};
  const access=createPublicMcpAccess({...verifier,statusReader:(_token,claims)=>oauth.isAccessActive(claims)});
  const consent=authority('consent'),hash=value=>createHash('sha256').update(value).digest('hex');
  function consentDigest(grant,owner){return hash(JSON.stringify({issuer:oauth.issuer,subject:ownerSubject,owner:owner.identity,grant}));}
  function authorization(p){
    const state=p.get('state');if(!state||state.length>256||!/^[\x21-\x7e]+$/.test(state))throw fail();
    return {...oauth.validateAuthorizationRequest({clientId:p.get('client_id'),redirectUri:p.get('redirect_uri'),responseType:p.get('response_type'),scope:p.get('scope'),codeChallenge:p.get('code_challenge'),codeChallengeMethod:p.get('code_challenge_method'),resource:p.get('resource')}),state};
  }
  return async request=>{
    const u=new URL(request.url);if(u.origin!==oauth.issuer||request.url.length>8192)return json({error:'invalid_request'},400);
    try{
      if(u.pathname==='/.well-known/oauth-authorization-server'&&request.method==='GET'&&!u.search)return json({issuer:oauth.issuer,authorization_endpoint:oauth.issuer+'/authorize',token_endpoint:oauth.issuer+'/token',registration_endpoint:oauth.issuer+'/register',revocation_endpoint:oauth.issuer+'/revoke',response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],token_endpoint_auth_methods_supported:['none'],code_challenge_methods_supported:['S256'],scopes_supported:['mcp:invoke']});
      // Internal path is absent from the public Worker's OAuth allowlist.
      const internal=u.pathname==='/internal/tpn-status';
      if((internal||u.pathname==='/oauth/token-status')&&request.method==='POST'&&!u.search){
        const token=request.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/)?.[1];
        try{
          if (!internal) return json({active:true,issuer:oauth.issuer,resource:oauth.issuer+'/mcp',...await access.authorize(token)});
          // Keep the verified context in this invocation only. authorize()
          // verifies signature and expiry before and after this live read.
          let affinity, desktopClient, connectorClient;
          const validator = createPublicMcpAccess({...verifier, statusReader: (_token, {tokenId, subject}) => {
            if (!/^[A-Za-z0-9_-]{24}$/.test(tokenId)) return false;
            const states = authority.readStatus();
            const grant = states.get('access')?.[tokenId];
            const now = clock();
            if (!grant || grant.subject !== subject || !(grant.exp > Math.floor(now/1000)) ||
                typeof grant.familyId !== 'string' || !grant.familyId) return false;
            const active = Object.values(states.get('refresh') ?? {}).filter(r =>
              r.familyId === grant.familyId && r.subject === subject &&
              r.status === 'active' && r.expiresAt > now);
            if (active.length !== 1) return false;
            const client = active[0].clientId;
            if (desktop) {
              desktopClient = client === desktopId;
              if (!desktopClient) {
                const uris = states.get('clients')?.[client]?.redirect_uris;
                connectorClient = Array.isArray(uris) && uris.length > 0 && uris.every(uri => {
                  const origin = new URL(uri).origin;
                  return redirects.has(origin) && ['https://chatgpt.com','https://chat.openai.com'].includes(origin);
                });
              }
            }
            affinity = hash(JSON.stringify(['tpn-v1',oauth.issuer,subject,grant.familyId]));
            return true;
          }});
          const claims = await validator.authorize(token);
          return json({active:true,affinity,desktopClient,connectorClient,issuer:oauth.issuer,resource:oauth.issuer+'/mcp',...claims});}catch(e){if(e.code==='invalid_token')return json({active:false},401);throw e;}
      }
      if(u.pathname==='/register'&&request.method==='POST'&&!u.search){
        const metadata=normalizePublicClientMetadata(JSON.parse(await body(request,'application/json')));
        if(metadata.redirect_uris.some(uri=>!redirects.has(new URL(uri).origin)))throw fail();
        return json(await oauth.registerDynamicClient(metadata),201);
      }
      if(u.pathname==='/authorize'){
        const owner=await authenticateOwner(request);
        if(typeof owner?.identity!=='string'||!owner.identity||owner.identity.length>256)return json({error:'owner_login_required'},403);
        await oauth.refreshRegisteredClients();
        if(request.method==='GET'){
          // OIDC-style ui_locales is a presentation hint used by ChatGPT.
          // Accept one bounded language-tag list on GET only; never include
          // it in the grant, consent digest, callback, or token exchange.
          const p=params(u.search,[...fields,'ui_locales']);
          if(p.has('ui_locales')){const hint=p.get('ui_locales');if(hint.length>256||!/^[A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*(?: [A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*)*$/.test(hint))throw fail();p.delete('ui_locales');}
          const grant=authorization(p);
          const proof=randomBytes(32).toString('base64url'),now=clock();
          await consent.transact(state=>{for(const [id,record] of Object.entries(state.records))if(record.expiresAt<=now)delete state.records[id];if(Object.keys(state.records).length>=128)throw Error('Consent capacity reached');state.records[hash(proof)]={digest:consentDigest(grant,owner),expiresAt:now+300000};});
          const hidden=fields.map(k=>`<input type="hidden" name="${k}" value="${esc(p.get(k)??'')}">`).join('');
          // Browser form navigation under no-referrer can send Origin:null.
          // Keep exact-origin POST validation; send at most the origin, not
          // the authorization query, from this document. Chromium also
          // checks the registered callback on the form's 303 redirect.
          const callbackOrigin=new URL(grant.redirectUri).origin;
          if(!redirects.has(callbackOrigin)&&!(desktop&&grant.clientId===desktopId&&grant.redirectUri===desktopCallback))throw fail();
          return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Authorize Codas</title><main><h1>Authorize Codas</h1><p>Client: ${esc(grant.clientId)}</p><p>Callback: ${esc(grant.redirectUri)}</p><p>Allow this client to use your approved Codas workspaces, including on the replacement Core. ${grant.clientId===desktopId?'This local client may run commands as your user, edit files and interact with terminals. Approve only if you started the local Codas client.':''}</p><form method="post" action="/authorize">${hidden}<input type="hidden" name="owner_proof" value="${proof}"><button name="decision" value="approve">Approve</button><button name="decision" value="deny">Deny</button></form></main></html>`,{headers:{...headers,'referrer-policy':'strict-origin','content-type':'text/html; charset=utf-8','content-security-policy':"default-src 'none'; form-action 'self' "+callbackOrigin+"; base-uri 'none'; frame-ancestors 'none'",'x-frame-options':'DENY'}});
        }
        if(request.method!=='POST'||u.search)return json({error:'invalid_request',error_description:'Consent requires a fresh authorization form submission.'},400);
        if(request.headers.get('origin')!==oauth.issuer)return json({error:'invalid_request',error_description:'Consent form origin verification failed. Reopen authorization from the connector.'},400);
        const p=params(await body(request,'application/x-www-form-urlencoded'),[...fields,'owner_proof','decision']),grant=authorization(p),decision=p.get('decision');
        const proof=p.get('owner_proof');
        if(!['approve','deny'].includes(decision)||!/^[A-Za-z0-9_-]{43}$/.test(proof??''))return json({error:'owner_approval_required',error_description:'A valid consent form and explicit decision are required.'},403);
        const valid=await consent.transact(state=>{const id=hash(proof),record=state.records[id];if(!record||record.expiresAt<=clock()||record.digest!==consentDigest(grant,owner))return false;delete state.records[id];return true;});
        if(!valid)return json({error:'owner_approval_required',error_description:'Consent has expired, was already submitted, or no longer matches the request. Reopen authorization.'},403);
        const callback=new URL(grant.redirectUri);callback.searchParams.set('state',grant.state);
        if(decision==='deny')callback.searchParams.set('error','access_denied');
        else{
          callback.searchParams.set('code',await oauth.issueDurableCode({ownerApproved:true,subject:ownerSubject,...grant}));
        }
        return new Response(null,{status:303,headers:{...headers,location:callback.href}});
      }
      if(u.pathname==='/token'&&request.method==='POST'&&!u.search){
        const p=params(await body(request,'application/x-www-form-urlencoded'),['grant_type','code','client_id','redirect_uri','code_verifier','resource','refresh_token']);
        await oauth.refreshRegisteredClients();
        const common={clientId:p.get('client_id'),resource:p.get('resource')};
        if(p.get('grant_type')==='authorization_code')return json(await oauth.redeemCodeWithRefresh({...common,code:p.get('code'),redirectUri:p.get('redirect_uri'),codeVerifier:p.get('code_verifier')}));
        if(p.get('grant_type')==='refresh_token')return json(await oauth.exchangeRefreshToken({...common,refreshToken:p.get('refresh_token')}));
        return json({error:'unsupported_grant_type'},400);
      }
      if(u.pathname==='/revoke'&&request.method==='POST'&&!u.search){const p=params(await body(request,'application/x-www-form-urlencoded'),['token','client_id','token_type_hint']);await refresh.revoke({refreshToken:p.get('token'),clientId:p.get('client_id')});return new Response(null,{status:200,headers});}
      return json({error:'not_found'},404);
    }catch(e){if(['invalid_grant','invalid_request','invalid_client_metadata'].includes(e.code)||e instanceof SyntaxError)return json({error:e.code??'invalid_request'},400);if(e.code==='client_registration_limited')return json({error:'temporarily_unavailable'},429);return json({error:'temporarily_unavailable'},503);}
  };
}
