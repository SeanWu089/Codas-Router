import {DCE_WORKSPACE_PROFILE,workspaceCallGuidance,groupedReadHint} from './dce-workspace-tools.js';
import {dceAcceptanceTools} from './mcp-device-tools.js';
import {readWssBody,decodeWssBody,WSS_MAX_RESPONSE_BODY} from './dce-wss-protocol.js';
import {parseMcpResponseBody} from './mcp-routing.js';

const version='2026-07-28',prefix='io.modelcontextprotocol/';
const serverInfo={name:'codas-dce',title:'Codas DCE',version:'1.0.0'};
const instructions='DCE tool definitions are independent of Core availability. Tool execution requires an authorized, elected Core.';
function instructionsFor(profile,options) {
  if (profile !== DCE_WORKSPACE_PROFILE) return instructions;
  return instructions + ' ' + workspaceCallGuidance + (options?.multipleReads?' '+groupedReadHint:'');
}
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const validId=x=>typeof x==='string'||Number.isSafeInteger(x);
const cache={ttlMs:0,cacheScope:'private'};
const modernResult=result=>({...result,resultType:'complete',_meta:{...result._meta,[prefix+'serverInfo']:serverInfo}});
const reply=(payload,result)=>Response.json({jsonrpc:'2.0',id:payload.id,result:modernResult(result)},{headers:{'cache-control':'no-store'}});
const rpcError=(p,status,code,message)=>Response.json({jsonrpc:'2.0',...(validId(p?.id)?{id:p.id}:{}),error:{code,message}},{status,headers:{'cache-control':'no-store'}});

export function isModernMcp(payload,headers){return payload?.method==='server/discover'||headers.get('mcp-protocol-version')===version||object(payload?.params?._meta)&&Object.hasOwn(payload.params._meta,prefix+'protocolVersion');}

// Match the running DevSpace 2026-era contract at the public boundary. Only
// the four existing scoped tools can cross into the legacy fenced Router.
export function prepareModernMcp(payload,headers,profile,cacheStatic=false,options){
  // This applies only to the public tool schemas, never an OAuth decision or a response.
  const catalogCache=cacheStatic?{...cache,ttlMs:60000}:cache;
  const error=(status,code,message)=>({response:rpcError(payload,status,code,message)});
  const invalid=()=>error(400,-32602,'Invalid parameters');
  if(!object(payload)||payload.jsonrpc!=='2.0'||!validId(payload.id)||!object(payload.params)||typeof payload.method!=='string')return error(400,-32600,'Invalid request');
  const {_meta:meta,...params}=payload.params;
  if(!object(meta)||typeof meta[prefix+'protocolVersion']!=='string'||headers.get('mcp-protocol-version')!==meta[prefix+'protocolVersion']||headers.get('mcp-method')!==payload.method)return error(400,-32020,'MCP request header mismatch');
  if(meta[prefix+'protocolVersion']!==version)return error(400,-32022,'Unsupported protocol version');
  if(!object(meta[prefix+'clientCapabilities']))return invalid();
  const client=meta[prefix+'clientInfo'];if(client!==undefined&&(!object(client)||typeof client.name!=='string'||typeof client.version!=='string'))return invalid();
  if(payload.method==='server/discover')return Object.keys(params).length?invalid():{response:reply(payload,{supportedVersions:[version],capabilities:{tools:{listChanged:false}},instructions:instructionsFor(profile,options),...catalogCache})};
  if(payload.method==='tools/list')return Object.keys(params).some(k=>k!=='cursor')||params.cursor!=null?invalid():{response:reply(payload,{tools:dceAcceptanceTools(profile,options).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0),...catalogCache})};
  // No events, resources, subscriptions or ping in the modern tools-only
  // surface. Match the working DevSpace's 404/-32601, not an auth failure.
  if(payload.method!=='tools/call')return error(404,-32601,'Method not found');
  if(typeof params.name!=='string'||!dceAcceptanceTools(profile).some(t=>t.name===params.name))return invalid();
  if(headers.get('mcp-name')!==params.name)return error(400,-32020,'Mcp-Name does not match tool name');
  if(Object.keys(params).some(k=>!['name','arguments'].includes(k))||params.arguments!==undefined&&!object(params.arguments))return invalid();
  const legacy={jsonrpc:'2.0',id:payload.id,method:'tools/call',params};
  const forwardedHeaders=new Headers(headers);forwardedHeaders.set('mcp-protocol-version','2025-11-25');forwardedHeaders.set('accept','application/json, text/event-stream');for(const k of ['mcp-session-id','mcp-method','mcp-name','content-length'])forwardedHeaders.delete(k);
  return {legacy,headers:forwardedHeaders};
}

export async function modernMcpResponse(payload,response){
  if(!response.ok)return response;
  try{
    const body=decodeWssBody(await readWssBody(response,WSS_MAX_RESPONSE_BODY),WSS_MAX_RESPONSE_BODY),parsed=parseMcpResponseBody(response.headers.get('content-type'),body),items=Array.isArray(parsed)?parsed:[parsed];
    const matches=items.filter(x=>x?.jsonrpc==='2.0'&&x.id===payload.id&&(object(x.result)||object(x.error)));
    if(matches.length!==1)throw Error('missing or ambiguous response');
    const m=matches[0];if(m.error)return Response.json(m,{headers:{'cache-control':'no-store'}});
    if(!Array.isArray(m.result.content)||m.result.resultType&&m.result.resultType!=='complete')throw Error('unsupported Core result');
    return reply(payload,m.result);
  }catch{return rpcError(payload,502,-32603,'Core response could not be verified');}
}

// Only static protocol metadata belongs at the stable ingress. This is
// intentionally discoverable without an OAuth token (tool-level OAuth).
// In particular tools/call (including codas_dce_status) must still travel to
// the elected Core and pass its independent authorization and lease checks.
export function dceDiscoveryResponse(payload,profile,options){
  if(!payload||Array.isArray(payload)||payload.jsonrpc!=='2.0')return null;
  const headers={'cache-control':'no-store'};
  if(payload.method==='notifications/initialized'&&!Object.hasOwn(payload,'id'))return new Response(null,{status:202,headers});
  if(!['initialize','tools/list','ping'].includes(payload.method))return null;
  if(typeof payload.id!=='string'&&!Number.isSafeInteger(payload.id))return Response.json({error:'invalid_request'},{status:400,headers});
  const reply=(result)=>Response.json({jsonrpc:'2.0',id:payload.id,result},{headers});
  const error=message=>Response.json({jsonrpc:'2.0',id:payload.id,error:{code:-32602,message}},{headers});
  if(payload.method==='initialize'){
    if(typeof payload.params?.protocolVersion!=='string')return error('protocolVersion is required');
    const supported=['2025-03-26','2025-06-18','2025-11-25'];
    const protocolVersion=supported.includes(payload.params.protocolVersion)?payload.params.protocolVersion:'2025-11-25';
    return reply({protocolVersion,capabilities:{tools:{listChanged:false}},serverInfo:{name:'codas-dce',version:'1.0.0'},instructions:profile===DCE_WORKSPACE_PROFILE?instructionsFor(profile,options):'DCE tools are discoverable independently of Core availability. Actual tool execution requires an online elected Core.'});
  }
  if(payload.method==='tools/list')return payload.params?.cursor!=null?error('Invalid cursor'):reply({tools:dceAcceptanceTools(profile,options)});
  return reply({});
}

// Provide a tool-level OAuth challenge for recognized calls, without
// executing anything. Other unauthenticated RPC methods retain HTTP 401.
export function dceToolAuthResponse(payload,challenge,invalid=false,modern=false,profile){
  if(payload?.jsonrpc!=='2.0'||payload.method!=='tools/call'||(typeof payload.id!=='string'&&!Number.isSafeInteger(payload.id))||!dceAcceptanceTools(profile).some(t=>t.name===payload.params?.name))return null;
  const result={isError:true,content:[{type:'text',text:'Authentication required. Connect Codas DCE to run this tool.'}],_meta:{'mcp/www_authenticate':[challenge]}};
  return Response.json({jsonrpc:'2.0',id:payload.id,result:modern?modernResult(result):result},{status:invalid?401:200,headers:{'cache-control':'no-store',...(invalid?{'www-authenticate':challenge}:{})}});
}
