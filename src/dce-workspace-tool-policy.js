import path from 'node:path';
import os from 'node:os';
import {lstat,realpath} from 'node:fs/promises';
import {DCE_WORKSPACE_PROFILE,parseWorkspaceLiteCall} from './dce-workspace-tools.js';

// The existing local DevSpace remains responsible for its filesystem and
// command policy; a shell running as the owner is NOT an OS sandbox.
// This additional boundary is node-local, bound to the explicit session and
// the verified execution roots. It cannot grant a remote target or a new root.
const within=(root,target)=>{
  const r=path.relative(root,target);
  return r===''||(!path.isAbsolute(r)&&r!=='..'&&!r.startsWith('..'+path.sep));
};
const relativeFile=v=>typeof v==='string'&&v.length>0&&!path.isAbsolute(v)&&
  !path.win32.isAbsolute(v)&&!v.split(/[\\/]/).includes('..')&&!/^[a-z]:/i.test(v);
const directory=async p=>{
  if(typeof p!=='string'||!path.isAbsolute(p))return null;
  const real=await realpath(p);
  if(!within(real,p)||!within(p,real)||!(await lstat(real)).isDirectory())return null;
  return real;
};
export async function createDceWorkspaceToolPolicy({profile,nodeId,roots,active,authorizeNative,authorizeCurrent}={}){
  if(profile!==DCE_WORKSPACE_PROFILE||typeof nodeId!=='string'||!Array.isArray(roots)||!roots.length||
    typeof active!=='function'||typeof authorizeNative!=='function'||(authorizeCurrent!==undefined&&typeof authorizeCurrent!=='function')||active()!==true)throw Error('Explicit native workspace tool grant required');
  const approved=await Promise.all(roots.map(directory));
  if(approved.some(r=>!r))throw Error('Verified execution roots required');
  const workspaces=new Map(),sessions=new Map();
  const identity=async p=>{const s=await lstat(p,{bigint:true});return s.isDirectory()&&!s.isSymbolicLink()?String(s.dev)+':'+String(s.ino):null;};
  const rootIdentities=await Promise.all(approved.map(identity));
  if(rootIdentities.some(x=>!x))throw Error('Verified execution root identity required');
  const rootsIntact=async()=> (await Promise.all(approved.map(identity))).every((v,i)=>v===rootIdentities[i]);
  const scoped=async input=>{
    if(typeof input!=='string'||input.split(/[\\/]/).includes('..'))return null;
    const p=input==='~'?os.homedir():input.startsWith('~/')?path.join(os.homedir(),input.slice(2)):input;
    const real=await directory(p);
    if(!real)return null;
    for(const root of approved)if(await directory(root)===root&&within(root,real))return real;
    return null;
  };
  const authorize=async payload=>{
    try{
      if(active()!==true||!await rootsIntact())return false;
      const call=parseWorkspaceLiteCall(payload);
      if(!call)return false;
      const {name,args}=call;
      if(name==='open_workspace'){
        if(args.device_id!==undefined&&args.device_id!==nodeId||
          args.base_ref!==undefined&&args.mode!=='worktree'||!await scoped(args.path))return false;
      }else{
        const grant=workspaces.get(args.workspace_id);
        if(!grant||await scoped(grant.source)!==grant.source||await directory(grant.root)!==grant.root||await identity(grant.source)!==grant.sourceIdentity||await identity(grant.root)!==grant.rootIdentity)return false;
        if(name==='read'&&!relativeFile(args.path))return false;
        if(name==='exec_command'&&args.working_directory!==undefined&&!relativeFile(args.working_directory))return false;
        if(name==='write_stdin'&&sessions.get(args.session_id)!==args.workspace_id)return false;
      }
      return await authorizeNative(payload)===true&&(!authorizeCurrent||await authorizeCurrent()===true)&&active()===true&&await rootsIntact();
    }catch{return false;}
  };
  // Only a successful correlated local DevSpace response creates a binding
  // or command session. No client-supplied workspace ID is trusted by itself.
  const observe=async(payload,message)=>{
    const call=parseWorkspaceLiteCall(payload);
    if(!call||active()!==true||message?.id!==payload.id||message.error||message.result?.isError)return;
    const result=message.result?.structuredContent;
    if(!result||typeof result!=='object')return;
    const {name,args}=call;
    if(name==='open_workspace'){
      const source=await scoped(args.path),root=await directory(result.root);
      const mode=args.mode??'checkout';
      if(!source||!root||typeof result.workspace_id!=='string'||!result.workspace_id||
        (mode==='checkout'&&root!==source)||(mode==='worktree'&&(result.mode!=='worktree'||await directory(result.source_root)!==source)))throw Error('Unverified workspace result');
      const existing=workspaces.get(result.workspace_id);
      if(existing&&(existing.root!==root||existing.source!==source))throw Error('Workspace binding conflict');
      const sourceIdentity=await identity(source),rootIdentity=await identity(root);
      if(!sourceIdentity||!rootIdentity||!await rootsIntact())throw Error('Workspace identity changed');
      if(existing&&(existing.sourceIdentity!==sourceIdentity||existing.rootIdentity!==rootIdentity))throw Error('Workspace identity changed');
      workspaces.set(result.workspace_id,{source,root,sourceIdentity,rootIdentity});
    }else if(name==='exec_command'||name==='write_stdin'){
      if(result.running===true){
        if(!Number.isSafeInteger(result.session_id)||result.session_id<0)throw Error('Unverified command session');
        const prior=sessions.get(result.session_id);
        if(prior&&prior!==args.workspace_id)throw Error('Command session binding conflict');
        sessions.set(result.session_id,args.workspace_id);
      }else if(name==='write_stdin')sessions.delete(args.session_id);
    }
  };
  return Object.freeze({authorize,observe});
}
