// Common Codas Workspace Lite contract. No network or permission changes.
// An explicitly authorized native session may opt into this catalog.
export const DCE_WORKSPACE_PROFILE = 'workspace-lite-v1';
const fileReadGuidance = 'Prefer read for one file. Use offset and limit for line ranges.';
export const workspaceCallGuidance = 'Reuse the workspace_id for the same checkout and device. ' +
  fileReadGuidance + ' Never retry a denied read via the shell. ' +
  'Group short independent read-only checks in one exec_command when permitted. Keep separate approval boundaries, stop on prerequisite failure, and never replay an uncertain mutation.';
const string = (description, extra={}) => ({type:'string',description,...extra});
const integer = (description, minimum, maximum) => ({type:'integer',description,minimum,maximum});
const wid = string('Existing workspace ID on the selected execution node.',{minLength:1,maxLength:256});
const schema = (properties,required) => ({type:'object',properties,required,additionalProperties:false});
const tool = (name,description,inputSchema,readOnlyHint=false) => ({
  name,description,inputSchema,annotations:{readOnlyHint,destructiveHint:!readOnlyHint,idempotentHint:readOnlyHint}
});
export const groupedReadHint = 'If read offers additional_files, group 2 to 4 independent text files in this workspace. Supply the first path separately and check each file status.';
export function workspaceLiteTools({multipleReads=false}={}) {
  const fileFields=()=>({path:string('Relative file path.'),offset:integer('One-based starting line.',1,1000000000),limit:integer('Maximum lines.',1,100000)});
  const readArgs={workspace_id:wid,...fileFields()};
  if(multipleReads)readArgs.additional_files={
    type:'array',minItems:1,maxItems:3,
    description:'Up to three more relative text files. Each has its own optional offset and limit. Omit for a single read. No personal context or images in a group.',
    items:schema({...fileFields(),path:string('Relative text file path.',{minLength:1,maxLength:1024})},['path'])
  };
  return [
    tool('open_workspace','Open a workspace under the locally authorized roots. Select a device explicitly when ambiguous. Reuse the workspace_id for subsequent work on the same target and checkout.',
      schema({path:string('Absolute workspace path.'),mode:{type:'string',enum:['checkout','worktree']},base_ref:string('Optional Git base ref for worktree mode.'),device_id:string('Target Codas device ID.')},['path'])),
    tool('read','Read a file in the bound workspace. ' + fileReadGuidance + (multipleReads?' '+groupedReadHint:''),
      schema(readArgs,['workspace_id','path']),true),
    tool('apply_patch','Apply a DevSpace patch within the bound workspace.',
      schema({workspace_id:wid,patch:string('DevSpace patch text.',{minLength:1,maxLength:16000})},['workspace_id','patch'])),
    tool('exec_command','Run a shell command with the local user permissions in the bound workspace. ' + fileReadGuidance + ' Group short independent read-only checks on this target in one command when appropriate. Keep each result identifiable and preserve errors.',
      schema({workspace_id:wid,cmd:string('Shell command.',{minLength:1,maxLength:16000}),tty:{type:'boolean'},columns:integer('PTY width.',1,1000),rows:integer('PTY height.',1,1000),working_directory:string('Working directory relative to the workspace.'),yield_time_ms:integer('Maximum wait before returning a session. Omit for short commands. They return immediately on exit.',0,12000),max_output_tokens:integer('Output token budget.',1,100000)},['workspace_id','cmd'])),
    tool('write_stdin','Poll or send characters to a running DevSpace command session in the bound workspace.',
      schema({workspace_id:wid,session_id:integer('Running session ID.',0,Number.MAX_SAFE_INTEGER),chars:string('Characters to write, empty to poll.',{maxLength:16000}),columns:integer('Resize a PTY to this width.',1,1000),rows:integer('Resize a PTY to this height.',1,1000),yield_time_ms:integer('Maximum wait for the existing session. Avoid repeated short polls unless interacting.',0,12000),max_output_tokens:integer('Output token budget.',1,100000)},['workspace_id','session_id'])),
    tool('show_changes','Review accumulated changes in the bound workspace.',schema({workspace_id:wid},['workspace_id']),true)
  ];
}
const object = value => value!==null&&typeof value==='object'&&!Array.isArray(value);
function valid(value,s){
  if(s.type==='array')return Array.isArray(value)&&value.length>=s.minItems&&value.length<=s.maxItems&&value.every(v=>valid(v,s.items));
  if(s.type==='object')return object(value)&&s.required.every(k=>Object.hasOwn(value,k))&&Object.keys(value).every(k=>Object.hasOwn(s.properties,k)&&valid(value[k],s.properties[k]));
  if(s.type==='string')return typeof value==='string'&&value.length>=(s.minLength??0)&&value.length<=(s.maxLength??16000)&&(!s.enum||s.enum.includes(value))&&!value.includes('\0');
  if(s.type==='integer')return Number.isSafeInteger(value)&&value>=s.minimum&&value<=s.maximum;
  return s.type==='boolean'&&typeof value==='boolean';
}
// Only the public connector and a negotiated direct receiver may unpack
// multiple files. Ordinary local, Core and native calls keep their schema.
const groupedPath=p=>typeof p==='string'&&p.length>0&&p.length<=1024&&
  !/^[~\/\\]|^[a-z]:|[\x00-\x1f\x7f]/i.test(p)&&!p.split(/[\\/]/).includes('..');
export function parseWorkspaceLiteCall(payload,options) {
  if(!object(payload)||payload.jsonrpc!=='2.0'||payload.method!=='tools/call'||
    !(typeof payload.id==='string'||Number.isSafeInteger(payload.id))||
    !object(payload.params)||Object.keys(payload.params).some(k=>!['name','arguments'].includes(k)))return null;
  const {name,arguments:args={}}=payload.params;
  const definition=workspaceLiteTools(options).find(t=>t.name===name);
  if(!definition||!valid(args,definition.inputSchema))return null;
  if(name==='read'&&args.additional_files&&(!groupedPath(args.path)||
      !args.additional_files.every(item=>groupedPath(item.path))))return null;
  return {name,args};
}
