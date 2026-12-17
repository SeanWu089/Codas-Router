import {randomUUID} from 'node:crypto';
import {verifyOwnerDecision,ownerDecisionDigest} from './dce-owner-authorization.js';

// One short-lived handoff per admitted Mac. A link only correlates sessions.
// Only a fresh Access-authenticated owner POST can publish the signed packet.
export function createOwnerPair({storage,authority,contextOwner,ownerPublicKey,clock}){
  const sql=(...args)=>storage.sql.exec(...args);
  const fail=()=>{throw Error('DCE_OWNER_AUTHORITY_REFUSED');};
  sql('CREATE TABLE IF NOT EXISTS workspace_owner_pair(node TEXT PRIMARY KEY,id TEXT UNIQUE NOT NULL,expires INTEGER NOT NULL,request_id TEXT,ready INTEGER NOT NULL,packet TEXT)');
  const get=id=>{
    if(typeof id!=='string'||id.length!==36)fail();
    const row=[...sql('SELECT * FROM workspace_owner_pair WHERE id=? AND expires>?',id,clock())][0];
    if(!row)fail();
    return row;
  };
  function start(ctx,requestId){
    const node=ctx.nodeId,now=clock(),id=randomUUID();
    if(requestId===null){
      const prior=authority.ownerCurrent(contextOwner,node);
      if(!prior||prior.packet.decision.operation==='revoke')fail();
    }else if(!authority.pendingRequests(contextOwner).some(r=>r.nodeId===node&&r.requestId===requestId))fail();
    sql('DELETE FROM workspace_owner_pair WHERE expires<=?',now);
    sql('INSERT OR REPLACE INTO workspace_owner_pair(node,id,expires,request_id,ready,packet) VALUES(?,?,?,?,0,NULL)',node,id,now+300000,requestId);
    return {id};
  }
  function state(ctx,id){
    const row=get(id);
    if(ctx.nodeId!==row.node)fail();
    if(!row.ready)return {ready:false};
    const previous=authority.ownerCurrent(contextOwner,row.node)?.packet??null;
    return {ready:true,previous,requestId:row.request_id};
  }
  function stage(ctx,id,packet){
    const row=get(id);
    if(!row.ready||row.packet||row.node!==ctx.nodeId)fail();
    const d=verifyOwnerDecision(packet,ownerPublicKey);
    if(d.request.nodeId!==row.node||(row.request_id===null?d.operation!=='revoke':
       d.operation==='revoke'||d.request.requestId!==row.request_id))fail();
    sql('UPDATE workspace_owner_pair SET packet=? WHERE id=?',JSON.stringify(packet),id);
    return {digest:ownerDecisionDigest(packet,ownerPublicKey)};
  }
  function visit(id){
    const row=get(id);
    if(!row.ready)sql('UPDATE workspace_owner_pair SET ready=1 WHERE id=?',id);
    if(!row.packet)return {published:false};
    const packet=JSON.parse(row.packet);
    authority.publishDecision(contextOwner,packet);
    sql('DELETE FROM workspace_owner_pair WHERE id=?',id);
    return {published:true,revoked:packet.decision.operation==='revoke'};
  }
  return {start,state,stage,visit};
}
