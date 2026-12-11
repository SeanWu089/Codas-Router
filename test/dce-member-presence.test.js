import test from 'node:test';
import assert from 'node:assert/strict';
import {readDceMemberPresence,projectDceNetworkView} from '../src/dce-member-presence.js';
import {newNetworkIdentity,newNodeId} from '../src/network-identity.js';
const net=newNetworkIdentity(),{networkId,ownerId}=net,mac=net.coreNodeId,wpc=newNodeId(),phone=newNodeId(),revoked=newNodeId();
const manifest={networkId,ownerId,revision:1,digest:'digest',members:[mac,wpc,phone,revoked],eligible:[mac,wpc,revoked],revoked:[revoked]};
const election={protocol:2,manifest,acknowledged:[mac,wpc,revoked],authority:{version:1,epoch:64,lease:{ownerId:mac,expiresAt:110000}},pending:null};
const ledger={networkId,ownerId,revision:1,nodes:[{nodeId:mac,label:'Mac',platform:'darwin',coreAllowed:true},{nodeId:wpc,label:'Windows',platform:'win32',coreAllowed:true},{nodeId:phone,label:'Phone',platform:'android',coreAllowed:false},{nodeId:revoked,revoked:true}]};
const status={networkId,ownerId,epoch:64,latest:{revision:1,digest:'digest'},leaderNodeId:mac,leaseExpiresAt:110000,pending:null};
const now=100000;
const project=presence=>projectDceNetworkView({state:status,ledger,nodeId:mac,presence,now});
const read=observe=>readDceMemberPresence({state:{election},actor:mac,now,observe});
const win=view=>view.devices.find(d=>d.id===wpc);
test('authenticated candidate heartbeat displays online without changing Core or identity',()=>{
  const view=project(read(()=>({socketCount:1,admitted:true,lastPing:now-1000})));
  assert.equal(win(view).presence,'online');assert.equal(view.coreId,mac);assert.equal(view.epoch,64);
  assert.equal(view.devices.find(d=>d.id===phone).presence,'unknown');assert.equal(view.devices.length,3);
});
test('absent socket, stale, duplicate, invalid and future heartbeat remain distinct',()=>{
  assert.equal(win(project(read(()=>({socketCount:0})))).presence,'offline');
  for(const v of [{socketCount:1,admitted:true,lastPing:now-45001},{socketCount:2,admitted:true,lastPing:now},{socketCount:1,admitted:false,lastPing:now},{socketCount:1,admitted:true,lastPing:now+1},{}])assert.equal(win(project(read(()=>v))).presence,'unknown');
  assert.equal(win(project(read(()=>{throw Error('unavailable')}))).presence,'unknown');
});
test('legacy authority or mismatched revision, digest, epoch and roster cannot show false online',()=>{
  assert.equal(win(project()).presence,'unknown');
  const p=read(()=>({socketCount:1,admitted:true,lastPing:now}));
  for(const altered of [{...p,revision:2},{...p,digest:'wrong'},{...p,epoch:63},{...p,devices:[p.devices[0],p.devices[0],p.devices[1]]},{...p,devices:[null,p.devices[1],p.devices[2]]}])assert.equal(win(project(altered)).presence,'unknown');
});
test('pending membership revision disables remote presence and Core display',()=>{
  const p=readDceMemberPresence({state:{election:{...election,pending:{}}},actor:mac,now,observe:()=>({socketCount:1,admitted:true,lastPing:now})});
  assert.equal(p.devices.find(d=>d.id===wpc).presence,'unknown');
  const view=projectDceNetworkView({state:{...status,pending:{}},presence:read(()=>({socketCount:1,admitted:true,lastPing:now})),ledger,nodeId:mac,now});assert.equal(view.coreId,null);assert.equal(win(view).presence,'unknown');
});
test('revoked and nonmembers cannot get a roster; display coordinates match the elected Core',()=>{
  for(const actor of [revoked,newNodeId()])assert.equal(readDceMemberPresence({state:{election},actor,now,observe:()=>({socketCount:1,admitted:true,lastPing:now})}),null);
  const p=read(()=>({socketCount:1,admitted:true,lastPing:now}));
  assert.equal(p.localId,mac);assert.equal(p.coreId,mac);assert.equal(p.networkId,networkId);
  assert.equal(win(project({...p,localId:wpc})).presence,'unknown');
});
