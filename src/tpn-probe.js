import {parseWorkspaceLiteCall} from './dce-workspace-tools.js';
// Explicit checkout still requires target-native path and Owner verification.
export function probeName(payload){
  const call=parseWorkspaceLiteCall(payload);
  if(!call)return null;
  const {name,args}=call;
  if(name==='open_workspace'&&args.mode==='checkout'&&args.device_id&&!('base_ref' in args))return 'checkout';
  if(name==='read'&&args.path==='README.md'&&args.offset===3&&args.limit===2)return 'read';
  if(name==='exec_command'&&args.cmd==='printf TPN_OK'&&Object.keys(args).length===2)return 'command';
  return null;
}
