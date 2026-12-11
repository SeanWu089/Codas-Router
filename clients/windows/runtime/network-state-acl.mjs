// Native Windows ACL adapter. No .ps1 execution or execution-policy change.
// icacls performs the grant only on a newly created empty directory;
// standard read-only Get-Acl/Get-Item cmdlets inspect the actual descriptor.
// Existing directories and files are never silently repaired.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";

const run = promisify(execFile);
const equal = (a,b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
const SID = /^S-1-\d+(?:-\d+)+$/;
function reject() { throw new Error("PRIVATE_STATE_ACL_REQUIRED"); }

// Intentionally support a narrow descriptor subset. Unknown ACE types, rights,
// flags, owners and untrusted principals fail closed rather than being repaired.
export function verifyPrivateDescriptor(sddl, sid, { root = false, elevatedAdministrator = false } = {}) {
  if (!SID.test(sid) || typeof sddl !== "string") reject();
  const match = /^O:(S-1-\d+(?:-\d+)+|BA)G:[^:]+D:([A-Z]*)(\(.*\))$/.exec(sddl.trim());
  if (!match || (match[1] !== sid && !(elevatedAdministrator && ["BA", "S-1-5-32-544"].includes(match[1]))) || (root && !match[2].includes("P")) ||
      !/^(?:P|AI|AR)*$/.test(match[2])) reject();
  const acePattern = /\(([^()]*)\)/g;
  const aces = [...match[3].matchAll(acePattern)];
  if (!aces.length || aces.map(a=>a[0]).join("") !== match[3]) reject();
  let full = false, inheritable = false;
  const allowed = new Set([sid, "SY", "BA", "S-1-5-18", "S-1-5-32-544"]);
  for (const [,ace] of aces) {
    const [type,flags,rights,object,inheritObject,trustee,...extra] = ace.split(";");
    if (extra.length || type !== "A" || object || inheritObject ||
        !allowed.has(trustee) || !/^(?:OI|CI|ID|IO|NP)*$/.test(flags) ||
        !/^(?:FA|0x[0-9a-f]+|(?:FR|FW|FX|RC|SD|WD|WO|GA|GR|GW|GX)+)$/i.test(rights)) reject();
    if (trustee === sid && /^(?:FA|0x1f01ff)$/i.test(rights) && !flags.includes("IO")) {
      full = true;
      if (flags.includes("OI") && flags.includes("CI") && !flags.includes("ID")) inheritable = true;
    }
  }
  if (!full || (root && !inheritable)) reject();
  return true;
}

// Read native ACEs using numeric SIDs rather than SDDL aliases (e.g. LA on
// an elevated local Administrator). Preserve the same owner/DACL/ACE gates.
export function verifyNativeDescriptor(value, sid, {root=false,elevatedAdministrator=false}={}) {
  if (!SID.test(sid) || !value || !Number.isInteger(value.control) || !(value.control & 4) ||
      (root && !(value.control & 4096)) || !Array.isArray(value.aces) || !value.aces.length ||
      !(value.owner===sid || (elevatedAdministrator && value.owner==='S-1-5-32-544'))) reject();
  const trusted=new Set([sid,'S-1-5-18','S-1-5-32-544']);
  let full=false,inheritable=false;
  for(const a of value.aces){
    if(a?.kind!=='CommonAce'||a.callback!==false||a.qualifier!==0||!trusted.has(a.sid)||
       !Number.isInteger(a.flags)||a.flags<0||(a.flags&~31)!==0||
       !Number.isInteger(a.mask)||a.mask===0||a.mask < -2147483648||a.mask>2147483647)reject();
    if(a.sid===sid&&(a.mask>>>0)===0x1f01ff&&!(a.flags&8)){
      full=true;if((a.flags&3)===3&&!(a.flags&16))inheritable=true;
    }
  }
  if(!full||(root&&!inheritable))reject();
  return true;
}
const nativeDescriptor = "$raw=[Security.AccessControl.RawSecurityDescriptor]::new((Get-Acl -LiteralPath $p).GetSecurityDescriptorBinaryForm(),0); $desc=[PSCustomObject]@{owner=$raw.Owner.Value;control=[int]$raw.ControlFlags;aces=@($raw.DiscretionaryAcl | ForEach-Object { [PSCustomObject]@{kind=$_.GetType().Name;callback=$_.IsCallback;qualifier=[int]$_.AceQualifier;sid=$_.SecurityIdentifier.Value;flags=[int]$_.AceFlags;mask=$_.AccessMask} })}";

export function createWindowsPrivateDirectoryAdapter({
  environment = process.env, platform = process.platform, exec = run, appFolder = "CodasWindowsAgent",
  batchRead = false, isolatedBeta = false
} = {}) {
  const envValue = name => Object.entries(environment).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const localAppData = envValue("LOCALAPPDATA"), systemRoot = envValue("SystemRoot");
  if (platform !== "win32" || !localAppData || !systemRoot) reject();
  const base = path.resolve(localAppData);
  if (!["CodasWindowsAgent", "CodasWindowsNetworkPreview", "CodasDceCandidateExport", "CodasWindowsRuntime", "CodasWindowsDceSelection"].includes(appFolder) &&
      !(isolatedBeta === true && /^CodasDceBeta\d{8}$/.test(appFolder))) reject();
  const parent = path.join(base,appFolder);
  const stateDir = path.join(parent,"network-v2");
  const system32 = path.join(systemRoot,"System32");
  const powershell = path.join(system32,"WindowsPowerShell","v1.0","powershell.exe");
  const invoke = async (program,args,extra={}) => {
    const env={...environment,...extra};
    // PowerShell 7 hosts can export incompatible module paths to Windows
    // PowerShell 5.1. Use only the selected system executable's own modules,
    // not user or CI module paths. Keep all ACL checks and fail closed.
    if(program===powershell){
      for(const key of Object.keys(env))if(key.toLowerCase()==="psmodulepath")delete env[key];
      env.PSModulePath=path.join(path.dirname(powershell),"Modules");
    }
    const {stdout} = await exec(program,args,{windowsHide:true,timeout:8000,maxBuffer:64*1024,env});
    return stdout.trim();
  };
  const inspect = (file,command) => invoke(powershell,[
    "-NoLogo","-NoProfile","-NonInteractive","-Command",command
  ],{CODAS_ACL_QUERY:file});
  const plain = async (file, directory) => {
    const stat = await lstat(file);
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) ||
        !equal(await realpath(file),file)) reject();
    // Numeric FileAttributes enum avoids localized output; bit 0x400 is reparse.
    const attrs = await inspect(file,"(Get-Item -LiteralPath $env:CODAS_ACL_QUERY -Force).Attributes.value__");
    if (!/^\d+$/.test(attrs) || (Number(attrs) & 1024)) reject();
  };
  // DCE calls this read-only path frequently while maintaining a lease.
  // Batch descriptor and reparse checks into one PowerShell invocation;
  // retain the same literal-path, ownership, ACE and realpath checks.
  // Elevated Windows tokens may create objects owned by Administrators.
  // Permit this already-trusted principal only for an enabled admin token;
  // retain all current-user full-access, protected-DACL and ACE checks.
  let administratorCheck;
  const elevated = () => administratorCheck ??= invoke(powershell,["-NoLogo","-NoProfile","-NonInteractive","-Command","$ErrorActionPreference='Stop'; $p=[Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()); $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"]).then(value=>value === "True");
  const verifyBatch = async (sid, elevatedAdministrator) => {
    for(const file of [base,parent,stateDir]){const stat=await lstat(file);if(stat.isSymbolicLink()||!stat.isDirectory()||!equal(await realpath(file),file))reject();}
    const entries=await readdir(stateDir,{withFileTypes:true});
    if(entries.length>32||entries.some(entry=>!entry.isFile()))reject();
    const items=[{file:base,directory:true,acl:false},{file:parent,directory:true,acl:false},
      {file:stateDir,directory:true,acl:true,root:true},...entries.map(entry=>({file:path.join(stateDir,entry.name),directory:false,acl:true}))];
    for(const item of items){const stat=await lstat(item.file);if(stat.isSymbolicLink()||(item.directory?!stat.isDirectory():!stat.isFile())||!equal(await realpath(item.file),item.file))reject();}
    const command="$ErrorActionPreference='Stop'; $items=ConvertFrom-Json -InputObject $env:CODAS_ACL_BATCH; $results=@($items | ForEach-Object { $p=$_.file; $i=Get-Item -LiteralPath $p -Force; $desc=$null; if($_.acl){"+nativeDescriptor+"}; [PSCustomObject]@{file=$p;attributes=[int]$i.Attributes;descriptor=$desc} }); ConvertTo-Json -InputObject $results -Depth 6 -Compress";
    let results;try{results=JSON.parse(await invoke(powershell,["-NoLogo","-NoProfile","-NonInteractive","-Command",command],{CODAS_ACL_BATCH:JSON.stringify(items)}));}catch{reject();}
    if(!Array.isArray(results)||results.length!==items.length)reject();
    for(let i=0;i<items.length;i++){const item=items[i],result=results[i];if(result?.file!==item.file||!Number.isInteger(result.attributes)||(result.attributes&1024))reject();if(item.acl)verifyNativeDescriptor(result.descriptor,sid,{root:item.root===true,elevatedAdministrator});}
  };
  return async (dir,{create}) => {
    if (!equal(dir,stateDir)) reject();
    const identity = await invoke(path.join(system32,"whoami.exe"),["/user","/fo","csv","/nh"]);
    const sid = /,"(S-1-\d+(?:-\d+)+)"$/.exec(identity)?.[1];
    if (!sid) reject();
    const elevatedAdministrator = await elevated();
    if(batchRead===true&&!create){await verifyBatch(sid,elevatedAdministrator);return;}
    await plain(base,true);
    if (create) await mkdir(parent).catch(e=>{if(e.code!=="EEXIST")throw e;});
    await plain(parent,true);
    let created = false;
    if (create) {
      try { await mkdir(stateDir); created = true; }
      catch(e) { if(e.code!=="EEXIST")throw e; }
    }
    await plain(stateDir,true);
    if (created) {
      // No state has been written; refuse an unexpected pre-existing child.
      if ((await readdir(stateDir)).length) reject();
      const icacls=path.join(system32,"icacls.exe");
      await invoke(icacls,[stateDir,"/grant:r","*"+sid+":(OI)(CI)F","*S-1-5-18:(OI)(CI)F"]);
      await invoke(icacls,[stateDir,"/inheritance:r"]);
    }
    const verify = async (file,root) => {
      let descriptor;
      try{descriptor=JSON.parse(await inspect(file,"$ErrorActionPreference='Stop'; $p=$env:CODAS_ACL_QUERY; "+nativeDescriptor+"; ConvertTo-Json -InputObject $desc -Depth 5 -Compress"));}catch{reject();}
      verifyNativeDescriptor(descriptor,sid,{root,elevatedAdministrator});
    };
    await verify(stateDir,true);
    const entries=await readdir(stateDir,{withFileTypes:true});
    if (entries.length > 32 || (created && entries.length)) reject();
    for (const entry of entries) {
      const file=path.join(stateDir,entry.name);
      if (!entry.isFile()) reject();
      await plain(file,false);
      await verify(file,false);
    }
  };
}
