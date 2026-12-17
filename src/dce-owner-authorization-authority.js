import {createHash} from 'node:crypto';
import {isNetworkId,isNodeId} from './network-identity.js';
import {ownerRequestBytes,verifyOwnerDecision,ownerDecisionDigest,validateOwnerDecisionTransition} from './dce-owner-authorization.js';

// Isolated authority adapter; intended for the existing Witness DO. Do not
// expose these methods directly as public MCP tools. The transport must
// establish member/Owner identity before supplying a trusted context.
// SQL transactionSync serializes admission and publication. Core role is
// deliberately absent from the Owner authorization contract.
export function createOwnerAuthorizationAuthority({storage,networkId,ownerId,issuer,ownerPublicKey,resolveMember,lookupMember,resolveOwner,clock=Date.now}={}){
  if(typeof storage?.transactionSync!=='function'||typeof storage?.sql?.exec!=='function'||
    !isNetworkId(networkId)||!isNetworkId(ownerId)||networkId===ownerId||typeof ownerPublicKey!=='string'||
    typeof resolveMember!=='function'||typeof lookupMember!=='function'||typeof resolveOwner!=='function')throw Error('DCE_OWNER_AUTHORITY_ADAPTER_REQUIRED');
  const sql=(...args)=>storage.sql.exec(...args),one=(...args)=>[...sql(...args)][0]??null;
  const refuse=()=>{throw Error('DCE_OWNER_AUTHORITY_REFUSED');};
  const hash=r=>createHash('sha256').update(ownerRequestBytes(r)).digest('hex');
  const scope=r=>r.networkId===networkId&&r.ownerId===ownerId&&r.issuer===issuer;
  const validateMember=m=>{
    if(!m||!scope(m)||!isNodeId(m.nodeId)||m.admitted!==true||m.revoked!==false||!['darwin','win32','android'].includes(m.platform))refuse();
    return m;
  };
  const member=context=>validateMember(resolveMember(context));
  const owner=context=>{const o=resolveOwner(context);if(!o||!scope(o)||o.ownerPublicKey!==ownerPublicKey||o.confirmedOwner!==true)refuse();};
  sql('CREATE TABLE IF NOT EXISTS workspace_owner_requests (id TEXT PRIMARY KEY,node TEXT NOT NULL,digest TEXT NOT NULL,value TEXT NOT NULL,expires INTEGER NOT NULL,consumed INTEGER NOT NULL DEFAULT 0)');
  sql('CREATE INDEX IF NOT EXISTS workspace_owner_pending ON workspace_owner_requests(consumed,expires)');
  sql('CREATE TABLE IF NOT EXISTS workspace_owner_decisions (node TEXT NOT NULL,sequence INTEGER NOT NULL,digest TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(node,sequence))');
  function latest(node){
    const row=one('SELECT sequence,digest,value FROM workspace_owner_decisions WHERE node=? ORDER BY sequence DESC LIMIT 1',node);
    if(!row)return null;
    const packet=JSON.parse(row.value),d=verifyOwnerDecision(packet,ownerPublicKey);
    if(!scope(d.request)||d.request.nodeId!==node||d.sequence!==row.sequence||ownerDecisionDigest(packet,ownerPublicKey)!==row.digest)refuse();
    return {packet,digest:row.digest,sequence:row.sequence};
  }
  function submitRequest(context,r){
    const digest=hash(r);
    return storage.transactionSync(()=>{
      const m=member(context),now=clock();
      if(!scope(r)||m.nodeId!==r.nodeId||m.platform!==r.platform||r.createdAt>now||r.expiresAt<=now)refuse();
      const old=one('SELECT digest,consumed FROM workspace_owner_requests WHERE id=?',r.requestId);
      if(old){if(old.digest!==digest||old.consumed!==0)refuse();return {accepted:true,idempotent:true};}
      const pending=one('SELECT COUNT(*) AS n FROM workspace_owner_requests WHERE node=? AND consumed=0 AND expires>?',r.nodeId,now);
      if(pending.n>=8)refuse();
      sql('INSERT INTO workspace_owner_requests(id,node,digest,value,expires) VALUES(?,?,?,?,?)',r.requestId,r.nodeId,digest,JSON.stringify(r),r.expiresAt);
      return {accepted:true,idempotent:false};
    });
  }
  function pendingRequests(context){
    return storage.transactionSync(()=>{
      owner(context);
      return [...sql('SELECT digest,value FROM workspace_owner_requests WHERE consumed=0 AND expires>? ORDER BY expires LIMIT 64',clock())].map(row=>{
        const r=JSON.parse(row.value);if(!scope(r)||hash(r)!==row.digest)refuse();return r;
      });
    });
  }
  function publishDecision(context,packet){
    const d=verifyOwnerDecision(packet,ownerPublicKey),digest=ownerDecisionDigest(packet,ownerPublicKey),r=d.request;
    return storage.transactionSync(()=>{
      owner(context);const now=clock();
      if(!scope(r)||d.issuedAt>now)refuse();
      const prior=latest(r.nodeId);
      if(prior?.digest===digest)return {accepted:true,idempotent:true,sequence:d.sequence,digest};
      validateOwnerDecisionTransition(prior?.packet??null,packet,ownerPublicKey);
      if(d.operation!=='revoke'){
        const target=validateMember(lookupMember(r.nodeId));
        if(target.nodeId!==r.nodeId||target.platform!==r.platform)refuse();
        const row=one('SELECT node,digest,expires,consumed FROM workspace_owner_requests WHERE id=?',r.requestId);
        if(!row||row.node!==r.nodeId||row.digest!==hash(r)||row.consumed!==0||row.expires<=now||d.expiresAt<=now)refuse();
        // Owner-signed approval consumes the exact authenticated request.
        // Target membership is checked here and on every current-state read.
        sql('UPDATE workspace_owner_requests SET consumed=1 WHERE id=?',r.requestId);
      }
      sql('INSERT INTO workspace_owner_decisions(node,sequence,digest,value) VALUES(?,?,?,?)',r.nodeId,d.sequence,digest,JSON.stringify(packet));
      return {accepted:true,idempotent:false,sequence:d.sequence,digest};
    });
  }
  function current(context){
    return storage.transactionSync(()=>{
      const m=member(context),record=latest(m.nodeId);
      if(record&&record.packet.decision.request.platform!==m.platform)refuse();
      return record?{sequence:record.sequence,digest:record.digest}:null;
    });
  }
  function ownerCurrent(context,nodeId){
    if(!isNodeId(nodeId))refuse();
    return storage.transactionSync(()=>{owner(context);return latest(nodeId);});
  }
  function decisionsAfter(context,sequence=0){
    if(!Number.isSafeInteger(sequence)||sequence<0)refuse();
    return storage.transactionSync(()=>{
      const m=member(context);
      return [...sql('SELECT sequence,digest,value FROM workspace_owner_decisions WHERE node=? AND sequence>? ORDER BY sequence LIMIT 64',m.nodeId,sequence)].map(row=>{
        const p=JSON.parse(row.value),d=verifyOwnerDecision(p,ownerPublicKey);
        if(!scope(d.request)||d.request.nodeId!==m.nodeId||d.request.platform!==m.platform||d.sequence!==row.sequence||ownerDecisionDigest(p,ownerPublicKey)!==row.digest)refuse();
        return p;
      });
    });
  }
  return Object.freeze({submitRequest,pendingRequests,publishDecision,current,ownerCurrent,decisionsAfter});
}
