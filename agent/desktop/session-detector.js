// Discover the active, local graphical login instead of guessing DISPLAY=:0.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
const parse = s => Object.fromEntries(s.trim().split('\n').filter(x=>x.includes('=')).map(x=>[x.slice(0,x.indexOf('=')),x.slice(x.indexOf('=')+1)]));
function command(args) { return execFileSync('loginctl',args,{encoding:'utf8',timeout:1500,stdio:['ignore','pipe','ignore']}); }
export function detectSession({env=process.env,uid=process.getuid?.(),run=command,stat=fs.statSync,list=fs.readdirSync}={}) {
  if (uid==null) return {type:'headless',active:false};
  const runtime='/run/user/'+uid;
  const socket=p=>{try{const s=stat(p);return s.isSocket()&&s.uid===uid;}catch{return false;}};
  let sessions=[];
  try { sessions=run(['list-sessions','--no-legend','--no-pager']).trim().split('\n').filter(Boolean).map(s=>s.trim().split(/\s+/)).filter(s=>Number(s[1])===uid); }catch{}
  for(const [id] of sessions){
    let p;try{p=parse(run(['show-session',id,'-p','User','-p','Type','-p','Active','-p','Remote','-p','LockedHint','-p','Desktop','-p','Display']));}catch{continue;}
    if(Number(p.User)!==uid||p.Active!=='yes'||p.Remote==='yes'||!['wayland','x11'].includes(p.Type))continue;
    const result={id,type:p.Type,active:true,locked:p.LockedHint==='yes',desktop:p.Desktop||'',runtimeDir:runtime,dbusAddress:socket(path.join(runtime,'bus'))?'unix:path='+path.join(runtime,'bus'):undefined};
    if(p.Type==='wayland'){
      let names=[];try{names=list(runtime).filter(n=>/^wayland-\d+$/.test(n)).sort();}catch{}
      const candidates=[env.WAYLAND_DISPLAY,...names].filter(n=>typeof n==='string'&&/^wayland-\d+$/.test(n));
      result.waylandDisplay=candidates.find(n=>socket(path.join(runtime,n)));
    }else result.display=p.Display||env.DISPLAY;
    return result;
  }
  // A deliberately configured X11 display can be an isolated virtual desktop.
  if(env.DISPLAY && !env.WAYLAND_DISPLAY && env.XDG_SESSION_TYPE!=='wayland')return {type:'x11',active:true,locked:false,display:env.DISPLAY};
  return {type:'headless',active:false,locked:false};
}
export function sessionEnvironment(env=process.env,session=detectSession({env})){
  const next={...env};
  if(session.runtimeDir)next.XDG_RUNTIME_DIR=session.runtimeDir;
  if(session.dbusAddress)next.DBUS_SESSION_BUS_ADDRESS=session.dbusAddress;
  if(session.type==='wayland'){
    delete next.DISPLAY;
    next.XDG_SESSION_TYPE='wayland';
    if(session.waylandDisplay)next.WAYLAND_DISPLAY=session.waylandDisplay;
  }else if(session.type==='x11'){
    delete next.WAYLAND_DISPLAY;
    next.XDG_SESSION_TYPE='x11';
    if(session.display)next.DISPLAY=session.display;
  }else{delete next.DISPLAY;delete next.WAYLAND_DISPLAY;}
  return next;
}
