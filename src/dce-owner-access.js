// Cloudflare Access supplies the browser's authenticated application JWT.
// The Worker independently validates its signature and exact configured
// application/owner identity. No session cookie, email header, or machine
// service token is an owner authorization.
const publicKeyError=stage=>Object.assign(Error('Access public key verification unavailable'),{code:stage});
async function readAccessKeys(teamDomain,fetchFn){
  // Explicit controller avoids depending on the static timeout helper in
  // different Workers runtime versions. Keep the bounded request and reject
  // redirects; do not fall back to unauthenticated or cached stale keys.
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000);
  try{return await readAccessKeysWithSignal(teamDomain,fetchFn,controller.signal);}finally{clearTimeout(timer);}
}
async function readAccessKeysWithSignal(teamDomain,fetchFn,signal){
  let response;
  // Older Workers compatibility dates do not implement redirect:'error'.
  // Manual mode plus an explicit status check has the same no-follow policy.
  try{response=await fetchFn(teamDomain+'/cdn-cgi/access/certs',{redirect:'manual',signal,headers:{accept:'application/json'}});}catch(e){throw publicKeyError(signal.aborted?'jwks_fetch_timeout':e?.name==='TypeError'?'jwks_fetch_type_error':'jwks_fetch_failed');}
  if(!response.ok)throw publicKeyError('jwks_http_error');
  const reader=response.body?.getReader();if(!reader)throw publicKeyError('jwks_body_missing');
  let size=0,raw='',finished=false;const decoder=new TextDecoder();
  try{for(;;){const {done,value}=await reader.read();if(done){finished=true;break;}size+=value.byteLength;if(size>131072)throw publicKeyError('jwks_body_too_large');raw+=decoder.decode(value,{stream:true});}raw+=decoder.decode();}catch(e){throw publicKeyError(e?.code==='jwks_body_too_large'?e.code:'jwks_read_failed');}finally{if(!finished)try{await reader.cancel();}catch{}reader.releaseLock();}
  let keys;try{keys=JSON.parse(raw)?.keys;}catch{throw publicKeyError('jwks_json_invalid');}
  if(!Array.isArray(keys)||!keys.length)throw publicKeyError('jwks_keys_missing');
  return keys;
}
const validRsaKey=k=>k?.kty==='RSA'&&(k.alg===undefined||k.alg==='RS256')&&(k.use===undefined||k.use==='sig');
async function importAccessKey(jwk){
  try{return await crypto.subtle.importKey('jwk',jwk,{name:'RSASSA-PKCS1-v1_5',hash:'SHA-256'},false,['verify']);}catch{throw publicKeyError('jwks_import_failed');}
}
const publicKeyStages=new Set(['jwks_fetch_failed','jwks_fetch_timeout','jwks_fetch_type_error','jwks_http_error','jwks_body_missing','jwks_body_too_large','jwks_read_failed','jwks_json_invalid','jwks_keys_missing','jwks_import_failed','jwt_verify_failed']);
export function createDceOwnerAccess({teamDomain,audience,ownerIdentity,fetchFn=(...args)=>fetch(...args),clock=Date.now}={}){
  const issuer=new URL(teamDomain);
  if(issuer.origin!==teamDomain||issuer.protocol!=='https:'||!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer.hostname)||typeof audience!=='string'||!/^[a-f0-9]{64}$/.test(audience)||typeof ownerIdentity!=='string'||!ownerIdentity.trim()||ownerIdentity.length>256)throw Error('Explicit Access application and owner identity required');
  return async request=>{
    const token=request.headers.get('cf-access-jwt-assertion');
    if(typeof token!=='string'||token.length>16384)return null;
    const parts=token.split('.');if(parts.length!==3||parts.some(x=>!/^[A-Za-z0-9_-]+$/.test(x)))return null;
    let header,claims;try{header=JSON.parse(Buffer.from(parts[0],'base64url'));claims=JSON.parse(Buffer.from(parts[1],'base64url'));}catch{return null;}
    if(header?.alg!=='RS256'||typeof header.kid!=='string'||!/^[A-Za-z0-9_-]{1,160}$/.test(header.kid)||claims?.iss!==teamDomain||claims.type!=='app'||!Array.isArray(claims.aud)||!claims.aud.includes(audience)||claims.sub!==ownerIdentity||typeof claims.email!=='string'||!claims.email||claims.common_name!==undefined)return null;
    const validTime=()=>{const now=Math.floor(clock()/1000);return Number.isSafeInteger(claims.exp)&&Number.isSafeInteger(claims.iat)&&Number.isSafeInteger(claims.nbf)&&claims.exp>now&&claims.iat<=now+5&&claims.nbf<=now+5&&claims.exp>claims.iat;};
    if(!validTime())return null;
    const keys=await readAccessKeys(teamDomain,fetchFn);
    const matches=keys.filter(k=>k?.kid===header.kid&&validRsaKey(k));
    if(matches.length!==1)return null;
    // Use the Workers-native Web Crypto implementation, rather than relying
    // on Node compatibility shims for KeyObject details and RSA verification.
    const key=await importAccessKey(matches[0]);
    if(key.algorithm.modulusLength<2048)return null;
    let verified;try{verified=await crypto.subtle.verify('RSASSA-PKCS1-v1_5',key,Buffer.from(parts[2],'base64url'),new TextEncoder().encode(parts[0]+'.'+parts[1]));}catch{throw publicKeyError('jwt_verify_failed');}
    if(!verified||!validTime())return null;
    return {identity:claims.sub};
  };
}

// Read-only preflight for the real owner's browser. This deliberately cannot
// create grants, enroll devices, issue tokens or change the execution state.
export function createDceOwnerCheck({authenticateOwner,checkProviderIdentity}={}){
  if(typeof authenticateOwner!=='function')throw Error('Owner authenticator required');
  const reply=(body,status)=>Response.json(body,{status,headers:{'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff','x-frame-options':'DENY'}});
  return async request=>{
    const url=new URL(request.url);
    // Only enabled with the entire OAuth and MCP gateway disabled. Ignore
    // redirect query parameters: this GET cannot perform an OAuth operation.
    if(request.method!=='GET'||url.pathname!=='/authorize')return reply({error:'not_found'},404);
    let providerVerified=false;
    if(typeof checkProviderIdentity==='function')try{providerVerified=await checkProviderIdentity()===true;}catch{}
    try{
      const owner=await authenticateOwner(request);
      if(typeof owner?.identity!=='string'||!owner.identity)return reply({owner_verified:false,access_verified:providerVerified,error:providerVerified?'jwt_validation_rejected':'owner_login_required',check_version:3},403);
      return reply({owner_verified:true,access_verified:providerVerified,oauth_enabled:false,execution_enabled:false,check_version:3},200);
    }catch(e){return reply({owner_verified:false,access_verified:providerVerified,error:'verification_unavailable',stage:publicKeyStages.has(e?.code)?e.code:'internal_error',check_version:3},503);}
  };
}

// No user data or token is accepted. This readiness probe checks the same
// public JWKS transport/import as the verifier, never authorizes a request.
export async function checkDcePublicKeys(teamDomain,fetchFn=(...args)=>fetch(...args)){
  try{const issuer=new URL(teamDomain);if(issuer.origin!==teamDomain||issuer.protocol!=='https:'||!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer.hostname))throw Error('Invalid team domain');const keys=(await readAccessKeys(teamDomain,fetchFn)).filter(validRsaKey);if(!keys.length)throw publicKeyError('jwks_keys_missing');for(const key of keys)if((await importAccessKey(key)).algorithm.modulusLength<2048)throw publicKeyError('jwks_import_failed');return {public_keys_ready:true};}catch(e){return {public_keys_ready:false,stage:publicKeyStages.has(e?.code)?e.code:'internal_error'};}
}

// Diagnostic evidence from the direct Cloudflare invocation only. This
// never replaces the independently verified JWT required for OAuth consent.
export async function checkDceAccessContext(access,{audience,ownerIdentity}={}){
  if(!access||access.aud!==audience||typeof access.getIdentity!=='function')return false;
  const identity=await access.getIdentity();
  return identity?.user_uuid===ownerIdentity&&typeof identity.email==='string'&&identity.email.length>0&&identity.service_token_status!==true&&!identity.service_token_id;
}
