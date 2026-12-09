import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import {detectSession} from '../session-detector.js';
const unavailable=message=>Object.assign(new Error(message),{code:'AUTH_REQUIRED'});
export function portalRequest(op,args={}, {session=detectSession(),connect=net.createConnection}={}){
  if(session.type!=='wayland'||!session.active)return Promise.reject(Object.assign(new Error('No active Wayland login'),{code:'NO_DISPLAY'}));
  if(session.locked)return Promise.reject(Object.assign(new Error('Wayland session is locked'),{code:'DESKTOP_LOCKED'}));
  const socket=path.join(session.runtimeDir,'remote-mcp','wayland.sock');
  try{
    const st=fs.lstatSync(socket);
    if(!st.isSocket()||st.uid!==process.getuid()||st.mode&0o077)throw Error();
  }catch{return Promise.reject(unavailable('Wayland session detected; authorize the local Portal runtime once (see docs/runtime-v2.md).'));}
  return new Promise((resolve,reject)=>{
    const c=connect({path:socket});
    let data='',done=false;
    function finish(err,v){if(done)return;done=true;c.destroy();err?reject(err):resolve(v);}
    c.setTimeout(35000,()=>finish(Object.assign(new Error('Wayland Portal request timed out'),{code:'TIMEOUT'})));
    c.on('connect',()=>c.write(JSON.stringify({op,args})+'\n'));
    c.setEncoding('utf8');
    c.on('data',chunk=>{
      data+=chunk;
      if(data.length>1300000)return finish(Error('Portal result too large'));
      const nl=data.indexOf('\n');if(nl<0)return;
      try{const result=JSON.parse(data.slice(0,nl));if(result.error)return finish(Object.assign(new Error(result.error),{code:'PORTAL_ERROR'}));finish(null,result.result);}
      catch(e){finish(e);}
    });
    c.on('error',()=>finish(unavailable('Wayland Portal runtime not connected; initialize locally.')));
    c.on('end',()=>finish(Error('Portal disconnected')));
  });
}
export async function displayInfo(){
  const session=detectSession();
  if(session.type!=='wayland'||!session.active)throw Object.assign(new Error('No active Wayland session'),{code:'NO_DISPLAY'});
  try{return await portalRequest('status',{}, {session});}
  catch(e){return {platform:'linux-wayland',width:null,height:null,origin_x:0,origin_y:0,monitors:[],authorization:session.locked?'locked':'required',active:session.active,locked:session.locked,session_id:session.id,capabilities:{screenshot:false,pointer:false,keyboard:false,windows:false},reason:e.message};}
}
export const screenshot=args=>portalRequest('screenshot',args);
export const moveMouse=(px,py)=>portalRequest('move',{px,py});
export const click=args=>portalRequest('click',args);
export const drag=args=>portalRequest('drag',args);
export const scroll=args=>portalRequest('scroll',args);
export const typeText=text=>portalRequest('text',{text});
export const pressKeys=keys=>portalRequest('keys',{keys});
function unsupported(){throw Object.assign(new Error('Standard Wayland Portal does not provide global window listing or focus; use browser tabs or desktop observation.'),{code:'UNSUPPORTED_PLATFORM'});}
export const listWindows=async()=>unsupported();
export const focusWindow=async()=>unsupported();
