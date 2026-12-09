// Stdio relay. Only official Playwright extension authentication is used.
import fs from 'node:fs';
import path from 'node:path';
process.umask(0o077);
import readline from 'node:readline';
import {spawn} from 'node:child_process';
import {localGrant,root,pauseFile,extensionToken,argsFor,packageEntry,allowedTool,checkBrowserArgs} from './config.js';
import {sessionEnvironment} from '../desktop/session-detector.js';
const grant=localGrant();
if(!grant){console.error('Browser runtime not enrolled locally');process.exit(1);}
fs.mkdirSync(root,{recursive:true,mode:0o700});
const rootStat=fs.lstatSync(root);
if(!rootStat.isDirectory()||rootStat.isSymbolicLink()||rootStat.uid!==process.getuid?.()||(rootStat.mode&0o077)){console.error('Browser runtime directory must be private and owned by the current user');process.exit(1);}
const outputDir=fs.mkdtempSync(path.join(root,'session-'));
const cleanup=()=>{try{fs.rmSync(outputDir,{recursive:true,force:true});}catch{}};
process.on('exit',cleanup);
const source=sessionEnvironment();
const keys=['PATH','HOME','USER','LOGNAME','LANG','LC_ALL','LC_CTYPE','TMPDIR','DISPLAY','WAYLAND_DISPLAY','XDG_RUNTIME_DIR','XDG_SESSION_TYPE','XAUTHORITY','DBUS_SESSION_BUS_ADDRESS','PLAYWRIGHT_BROWSERS_PATH','SSL_CERT_FILE','SSL_CERT_DIR'];
const env=Object.fromEntries(keys.filter(k=>typeof source[k]==='string').map(k=>[k,source[k]]));
if(grant.mode==='extension'){
  const token=extensionToken();if(token)env.PLAYWRIGHT_MCP_EXTENSION_TOKEN=token;
}
const child=spawn(process.execPath,[packageEntry(),...argsFor(grant),'--output-dir',outputDir],{cwd:outputDir,env,stdio:['pipe','pipe','inherit']});
const input=readline.createInterface({input:process.stdin,crlfDelay:Infinity}),output=readline.createInterface({input:child.stdout,crlfDelay:Infinity});
let active=null;const listIds=new Set();
const send=m=>process.stdout.write(JSON.stringify(m)+'\n');
function reject(m,message){send({jsonrpc:'2.0',id:m.id,result:{isError:true,content:[{type:'text',text:message}]}});}
input.on('line',line=>{
  let m;try{m=JSON.parse(line);}catch{return;}
  if(!m||typeof m!=='object'||Array.isArray(m))return;
  if(m.method==='tools/call'){
    const fresh=localGrant();
    if(!fresh||JSON.stringify(fresh)!==JSON.stringify(grant)||fs.existsSync(pauseFile))return reject(m,'Browser authorization revoked, changed or paused');
    try{checkBrowserArgs(m.params?.name,m.params?.arguments||{},grant);}catch(e){return reject(m,e.message);}
    if(!Object.hasOwn(m,'id')||active!==null)return reject(m,'Browser session busy; re-observe before retrying');
    active=m.id;
  }
  if(m.method==='tools/list')listIds.add(m.id);
  child.stdin.write(JSON.stringify(m)+'\n');
});
output.on('line',line=>{
  let m;try{m=JSON.parse(line);}catch{return;}
  if(m.id===active&&(m.result||m.error))active=null;
  if(listIds.delete(m.id)&&Array.isArray(m.result?.tools))m.result.tools=m.result.tools.filter(t=>allowedTool(t.name,grant));
  send(m);
});
const stop=()=>{child.kill('SIGTERM');};
input.on('close',()=>child.stdin.end());
child.stdin.on('error',()=>{});
child.on('error',()=>{console.error('Browser runtime failed to start');process.exit(1);});
child.on('close',code=>{input.close();output.close();process.exit(code||0);});
for(const s of ['SIGINT','SIGTERM','SIGHUP'])process.on(s,stop);
