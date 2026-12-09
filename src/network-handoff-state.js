import { createHash } from "node:crypto";
import { isNodeId, validateNetworkIdentity } from "./network-identity.js";

// Private, membership-only checkpoint. Credential hashes are sensitive state:
// transfer only through a separately authorized private channel, never logs,
// public release manifests or repository contents.
export function validateMembershipCheckpoint(value) {
  if(value?.version!==1 || !Array.isArray(value.members) || value.members.length>500) {
    throw new Error("Invalid membership checkpoint");
  }
  const network=validateNetworkIdentity(value.network,{allowLaterEpoch:true});
  if(!isNodeId(value.targetNodeId) || value.targetNodeId===network.coreNodeId) throw new Error("Invalid handoff target");
  const ids=new Set(), hashes=new Set();
  const members=value.members.map(record=>{
    if(!record || !isNodeId(record.id) || record.id===network.coreNodeId || ids.has(record.id) ||
        record.networkId!==network.networkId || typeof record.label!=="string" ||
        !record.label.trim() || record.label.length>80 || /[\x00-\x1f\x7f]/.test(record.label) ||
        !["darwin","win32","linux","android"].includes(record.platform) ||
        !Array.isArray(record.roots) || record.roots.length!==0 ||
        !Array.isArray(record.capabilities) || record.capabilities.length!==0 ||
        typeof record.tokenHash!=="string" || !/^[A-Za-z0-9_-]{43}$/.test(record.tokenHash) ||
        hashes.has(record.tokenHash) ||
        !Number.isSafeInteger(record.createdAt) || !Number.isSafeInteger(record.rotatedAt) ||
        record.createdAt<0 || record.rotatedAt<record.createdAt ||
        (record.revokedAt!==undefined && (!Number.isSafeInteger(record.revokedAt) || record.revokedAt<=0))) {
      throw new Error("Invalid or execution-enabled checkpoint member");
    }
    ids.add(record.id);hashes.add(record.tokenHash);
    return {id:record.id,networkId:record.networkId,label:record.label,platform:record.platform,
      roots:[],capabilities:[],tokenHash:record.tokenHash,createdAt:record.createdAt,rotatedAt:record.rotatedAt,
      ...(record.revokedAt ? {revokedAt:record.revokedAt} : {})};
  }).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  const target=members.find(member=>member.id===value.targetNodeId);
  if(!target || target.revokedAt || !["darwin","win32","linux"].includes(target.platform)) {
    throw new Error("Handoff requires an active desktop member");
  }
  return {version:1,network,targetNodeId:value.targetNodeId,members};
}

export const membershipCheckpointDigest=value=>createHash("sha256")
  .update(JSON.stringify(validateMembershipCheckpoint(value))).digest("base64url");
