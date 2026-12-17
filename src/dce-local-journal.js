import {DatabaseSync} from 'node:sqlite';
import {lstatSync,openSync,closeSync,chmodSync} from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {createDceElectionState,applyDceElectionAction} from './dce-election.js';
import {dceLedgerManifest} from './dce-membership-ledger.js';
import {verifyDceJournalApproval} from './dce-journal-approval.js';
import {DCE_TASK_ACTIONS,applyDceTaskAction} from './dce-task-transition.js';

// Local SQLite reference for an independent journal/Witness transaction.
// Production Worker must implement equivalent atomic storage and transport.
// This does not host an endpoint or accept a caller-selected actor without
// checking a separately provisioned per-device secret.
export function openDceLocalJournal({directory,ownerPublicKey,initialLedger,initialPacket,domain,deviceSecrets,clock=Date.now}={}){
  if(process.platform==='win32'||!path.isAbsolute(directory??''))throw Error('POSIX private journal fixture required');
  const ds=lstatSync(directory);if(!ds.isDirectory()||ds.isSymbolicLink()||ds.uid!==process.getuid()||(ds.mode&0o077)!==0)throw Error('Unsafe private journal directory');
  const filename=path.join(directory,'dce-journal.sqlite');let created=false;
  try{const fd=openSync(filename,'wx',0o600);closeSync(fd);created=true;}catch(e){if(e.code!=='EEXIST')throw e;}
  const fs=lstatSync(filename);if(!fs.isFile()||fs.isSymbolicLink()||fs.nlink!==1||fs.uid!==process.getuid()||(fs.mode&0o077)!==0)throw Error('Unsafe private journal file');
  const db=new DatabaseSync(filename);chmodSync(filename,0o600);
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000; CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)');
  // Metadata and optional target-encrypted payloads only; no plaintext
  // payload, result, or execution capability. Local reference storage.
  db.exec('CREATE TABLE IF NOT EXISTS task_submissions (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS task_starts (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS task_payloads (id TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const taskStore={getPayload:id=>{const r=db.prepare('SELECT value FROM task_payloads WHERE id=?').get(id);return r?JSON.parse(r.value):null;},insertPayload:(id,v)=>db.prepare('INSERT INTO task_payloads(id,value) VALUES (?,?)').run(id,JSON.stringify(v)),list:()=>db.prepare('SELECT value FROM task_submissions ORDER BY id LIMIT 256').all().map(row=>JSON.parse(row.value)),get:id=>{const r=db.prepare('SELECT value FROM task_submissions WHERE id=?').get(id);return r?JSON.parse(r.value):null;},getStart:id=>{const r=db.prepare('SELECT value FROM task_starts WHERE id=?').get(id);return r?JSON.parse(r.value):null;},count:()=>db.prepare('SELECT count(*) AS n FROM task_submissions').get().n,insert:(id,v)=>db.prepare('INSERT INTO task_submissions(id,value) VALUES (?,?)').run(id,JSON.stringify(v)),insertStart:(id,v)=>db.prepare('INSERT INTO task_starts(id,value) VALUES (?,?)').run(id,JSON.stringify(v))};
  const read=()=>{const row=db.prepare('SELECT value FROM journal WHERE id=1').get();return row?JSON.parse(row.value):null;};
  const write=value=>db.prepare('INSERT INTO journal(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(JSON.stringify(value));
  const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  const hash=v=>createHash('sha256').update(v).digest('hex');
  const credentials=new Map(Object.entries(deviceSecrets??{}).map(([id,secret])=>{if(typeof secret!=='string'||!/^[a-f0-9]{64}$/.test(secret))throw Error('Invalid device secret');return [id,hash(secret)];}));
  try{transaction(()=>{
    const existing=read();if(existing){if(existing.ownerPublicKey!==ownerPublicKey)throw Error('Owner key pin mismatch');return;}
    if(!created||!initialLedger||!initialPacket)throw Error('Explicit journal bootstrap required');
    const m=dceLedgerManifest(initialLedger);
    if(m.revision!==1||JSON.stringify(m)!==JSON.stringify(initialPacket.manifest)||!verifyDceJournalApproval({packet:initialPacket,ownerPublicKey,networkId:m.networkId,ownerId:m.ownerId}))throw Error('Unapproved journal bootstrap');
    write({ownerPublicKey,election:createDceElectionState({ledger:initialLedger,domain,durability:'journal'}),committed:initialPacket,pendingPacket:null});
  });}catch(e){db.close();throw e;}
  const authenticate=(actor,secret)=>{const expected=credentials.get(actor);if(!expected||typeof secret!=='string'||!timingSafeEqual(Buffer.from(expected),Buffer.from(hash(secret))))throw Error('DCE authentication refused');};
  return Object.freeze({
    close(){db.close();},
    request({actor,secret,action,payload={},packet}={}){
      authenticate(actor,secret);
      return transaction(()=>{
        const state=read(),e=state.election,m=e.manifest,p=e.pending;
        const allowed=e.manifest.eligible.includes(actor),pendingAllowed=p?.manifest.eligible.includes(actor)===true;
        if(DCE_TASK_ACTIONS.includes(action))return applyDceTaskAction({state,actor,action,payload,now:clock(),presentedTokenHash:typeof payload.claim?.fencingToken==='string'?hash(payload.claim.fencingToken):undefined,store:taskStore});
        if(action==='fetch-revision'){
          const selected=p?state.pendingPacket:state.committed;
          return (p?pendingAllowed:allowed)&&selected?structuredClone(selected):null;
        }
        let approvedManifest,journalVerified=false;
        if(action==='begin-revision'){
          if(!verifyDceJournalApproval({packet,ownerPublicKey,networkId:m.networkId,ownerId:m.ownerId})||packet.previousDigest!==m.digest)return false;
          approvedManifest=packet.manifest;journalVerified=true;
        }
        if(action==='commit-revision'||action==='recover-revision'){
          journalVerified=Boolean(p&&state.pendingPacket&&JSON.stringify(state.pendingPacket.manifest)===JSON.stringify(p.manifest)&&verifyDceJournalApproval({packet:state.pendingPacket,ownerPublicKey,networkId:m.networkId,ownerId:m.ownerId}));
        }
        const token=randomBytes(32).toString('hex');
        const r=applyDceElectionAction({state:e,action,actor,payload,approvedManifest,journalVerified,now:clock(),newToken:token,newTokenHash:hash(token),presentedTokenHash:typeof payload.claim?.fencingToken==='string'?hash(payload.claim.fencingToken):undefined});
        if(r.changed){
          const next={...state,election:r.state};
          if(action==='begin-revision')next.pendingPacket=packet;
          if(action==='commit-revision'||action==='recover-revision'){next.committed=state.pendingPacket;next.pendingPacket=null;}
          write(next);
        }
        return r.result;
      });
    }
  });
}
