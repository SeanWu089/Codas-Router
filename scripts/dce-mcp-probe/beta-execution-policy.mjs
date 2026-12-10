// Deliberately narrower than the product's authorized tool set. A physical
// Beta run may only open its freshly created fixture and read one marker.
export function createBetaExecutionPolicy({root,nodeId,active=()=>false}={}) {
  if(typeof root!=='string'||!root||typeof nodeId!=='string'||!nodeId||typeof active!=='function')throw Error('Explicit fixture scope required');
  const exact=(value,required,optional=[])=>value&&typeof value==='object'&&!Array.isArray(value)&&required.every(k=>Object.hasOwn(value,k))&&Object.keys(value).every(k=>required.includes(k)||optional.includes(k));
  return payload=>{
    if(active()!==true||!payload||Array.isArray(payload)||payload.jsonrpc!=='2.0')return false;
    if(['initialize','notifications/initialized','tools/list','ping'].includes(payload.method))return true;
    if(payload.method!=='tools/call'||!exact(payload.params,['name'],['arguments']))return false;
    const {name,arguments:args={}}=payload.params;
    if(name==='codassol_list_devices'||name==='codas_dce_status')return exact(args,[]);
    if(name==='open_workspace')return exact(args,['path'],['mode','device_id'])&&args.path===root&&(args.mode===undefined||args.mode==='checkout')&&(args.device_id===undefined||args.device_id===nodeId);
    // The Router additionally rejects unbound/other-node workspace handles.
    if(name==='read')return exact(args,['workspace_id','path'])&&typeof args.workspace_id==='string'&&args.workspace_id.length>0&&args.path==='marker.txt';
    return false;
  };
}
