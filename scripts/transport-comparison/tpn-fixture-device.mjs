import {createDceWorkspaceToolPolicy} from '../../src/dce-workspace-tool-policy.js';
import {DCE_WORKSPACE_PROFILE} from '../../src/dce-workspace-tools.js';
import {currentOwnerAuthorization} from '../../src/dce-owner-authorization.js';
import {parseMcpResponseBody} from '../../src/mcp-routing.js';
import {tpnTarget} from '../../src/tpn-target.js';
import {readWssBody,decodeWssBody,WSS_MAX_RESPONSE_BODY} from '../../src/dce-wss-protocol.js';
export async function fixtureDevice({identity,issuer,ownerPublicKey,workspace,store,active,accessToken,backendPort,checkBackend,native,context}){
  const roots=[workspace],node=identity.nodeId;
  const policy=await createDceWorkspaceToolPolicy({profile:DCE_WORKSPACE_PROFILE,nodeId:node,roots,active,authorizeNative:native});
  return live=>tpnTarget({node,live,async authorize(payload,digest){
    if(!active()||!live()||!await policy.authorize(payload))return false;
    const grant=await currentOwnerAuthorization({identity,issuer,platform:process.platform,ownerPublicKey,localRoots:roots,
      store,latestDigest:async()=>digest});
    return !!grant&&active()&&live();
  },async prepare(payload){
    if(!await checkBackend())throw Error('Backend unavailable');
    const token=await accessToken(),request=structuredClone(payload);
    if(!token)throw Error('No local grant');
    delete request.params.arguments.device_id;
    return async()=>{
      const personal=await context?.read(payload);
      if(personal)return JSON.parse(personal.body);
      const response=await fetch('http://127.0.0.1:'+backendPort+'/mcp',{method:'POST',redirect:'error',
        headers:{authorization:'Bearer '+token,'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':'2025-11-25'},
        body:JSON.stringify(request),signal:AbortSignal.timeout(20000)});
      if(!response.ok)throw Error('Backend refused');
      const result=parseMcpResponseBody(response.headers.get('content-type'),decodeWssBody(await readWssBody(response,WSS_MAX_RESPONSE_BODY),WSS_MAX_RESPONSE_BODY));
      return (Array.isArray(result)?result:[result]).find(m=>m?.jsonrpc==='2.0'&&m.id===payload.id);
    };
  },async observe(payload,reply){
    await policy.observe(payload,reply);
    if(payload.params.name==='open_workspace')await context?.attach(reply);
  }});
}
