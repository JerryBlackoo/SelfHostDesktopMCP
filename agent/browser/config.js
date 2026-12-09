// Explicit local opt-in, fixed pinned upstream package, no copied Chrome credentials.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
export const VERSION='0.0.86';
export const root=path.join(os.homedir(),'.local','share','remote-mcp','browser');
export const grantFile=path.join(os.homedir(),'.config','remote-mcp','browser-runtime.json');
export const pauseFile=path.join(root,'paused');
const launcher=fileURLToPath(new URL('./launcher.js',import.meta.url));
export function localGrant(file=grantFile){
  try{
    const s=fs.lstatSync(file);
    if(!s.isFile()||s.isSymbolicLink()||s.uid!==process.getuid?.()||(s.mode&0o077))return null;
    const v=JSON.parse(fs.readFileSync(file,'utf8'));
    if(!['persistent','extension'].includes(v.mode)||v.enabled!==true)return null;
    if(v.mode==='extension'&&!/^(Default|Profile [0-9]+)$/.test(v.profile||'Default'))return null;
    if(v.uploadRoots!==undefined&&(!Array.isArray(v.uploadRoots)||v.uploadRoots.length>8||v.uploadRoots.some(p=>typeof p!=='string'||!path.isAbsolute(p))))return null;
    return v;
  }catch{return null;}
}
export function browserCommand(grant=localGrant()){
  return grant?[process.execPath,launcher]:null;
}
const SAFE_TOOLS=new Set(['browser_navigate','browser_navigate_back','browser_snapshot','browser_click','browser_type','browser_press_key','browser_select_option','browser_tabs','browser_wait_for','browser_take_screenshot','browser_hover','browser_drag','browser_handle_dialog','browser_fill_form','browser_resize']);
export function allowedTool(name,grant={}){
  return SAFE_TOOLS.has(name)||(name==='browser_file_upload'&&Array.isArray(grant.uploadRoots)&&grant.uploadRoots.length>0);
}
export function checkBrowserArgs(name,args={},grant={}){
  if(!allowedTool(name,grant))throw Error('Tool outside browser runtime allowlist');
  // Screenshots and snapshots return data in MCP, never write caller-chosen files.
  if(args.filename||args.fileName||args.outputPath)throw Error('Arbitrary output files are not permitted');
  if(name==='browser_navigate'){
    let u;try{u=new URL(args.url);}catch{throw Error('Invalid navigation URL');}
    if(!['http:','https:'].includes(u.protocol))throw Error('Only HTTP and HTTPS navigation is allowed');
    if(u.username||u.password)throw Error('URL credentials are not permitted');
  }
  if(name==='browser_file_upload'){
    if(!Array.isArray(args.paths)||args.paths.length===0||args.paths.length>10)throw Error('Specify 1–10 authorized upload files');
    const roots=grant.uploadRoots.map(p=>fs.realpathSync(p)).filter(p=>p!==path.parse(p).root&&p!==os.homedir()&&fs.statSync(p).isDirectory());
    for(const f of args.paths){
      if(typeof f!=='string'||!path.isAbsolute(f))throw Error('Upload path must be absolute');
      const actual=fs.realpathSync(f),s=fs.statSync(actual);
      if(!roots.some(root=>actual.startsWith(root+path.sep))||!s.isFile()||s.size>20*1024*1024)throw Error('Upload file outside approved roots or exceeds 20 MB');
    }
  }
}
export function extensionToken(lookup=spawnSync){
  // Do not read the Transporter credential; enroll this distinct client locally.
  try{const r=lookup('secret-tool',['lookup','application','remote-mcp','service','playwright-extension'],{encoding:'utf8',timeout:2000,maxBuffer:4096,stdio:['ignore','pipe','ignore']});
    const token=r.status===0&&typeof r.stdout==='string'?r.stdout.trim():'';
    return /^[A-Za-z0-9_-]{16,256}$/.test(token)?token:undefined;
  }catch{return undefined;}
}
export function argsFor(grant){
  const base=['--browser','chrome','--no-webmcp','--caps','vision','--codegen','none','--timeout-action','10000','--timeout-navigation','45000'];
  if(grant.mode==='extension')return [...base,'--extension','--profile-dir-name',grant.profile||'Default','--session-name','Remote MCP'];
  return [...base,'--user-data-dir',path.join(root,'profile'),'--sandbox',...(grant.headless?['--headless']:[])];
}
export function packageEntry(){
  // Own install preferred; reuse only the pinned, already installed dependency (not its credentials).
  for(const prefix of [path.join(root,'dependencies'),path.join(os.homedir(),'.local','share','transporter','browser-mcp')]){
    const p=path.join(prefix,'node_modules','@playwright','mcp');
    try{const m=JSON.parse(fs.readFileSync(path.join(p,'package.json'),'utf8'));if(m.name==='@playwright/mcp'&&m.version===VERSION&&fs.existsSync(path.join(p,'cli.js')))return path.join(p,'cli.js');}catch{}
  }
  throw Error('Install @playwright/mcp@'+VERSION+' in '+path.join(root,'dependencies'));
}
