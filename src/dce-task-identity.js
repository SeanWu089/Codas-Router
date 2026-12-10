import {createHash} from 'node:crypto';
import {isNetworkId,isNodeId} from './network-identity.js';

export function dceTaskSubmission(t){
  if(!isNetworkId(t?.networkId)||!isNodeId(t.targetNodeId)||!Number.isSafeInteger(t.expiresAt)||! /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(t.id??'')||typeof t.payload!=='string'||Buffer.byteLength(t.payload)>16384)throw Error('Invalid task envelope');
  return {id:t.id,networkId:t.networkId,targetNodeId:t.targetNodeId,expiresAt:t.expiresAt,digest:createHash('sha256').update(JSON.stringify([t.networkId,t.targetNodeId,t.id,t.expiresAt,t.payload])).digest('hex')};
}
