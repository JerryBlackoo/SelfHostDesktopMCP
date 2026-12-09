import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {detectSession,sessionEnvironment} from '../agent/desktop/session-detector.js';
import {localGrant,allowedTool,argsFor,extensionToken,packageEntry,checkBrowserArgs} from '../agent/browser/config.js';
import {desktopConn} from '../agent/desktop/index.js';

const mock = (type='wayland',locked='no')=>({
  uid:1000,env:{DISPLAY:':0',PATH:'/usr/bin'},run:args=>args[0]==='list-sessions'?'3 1000 jerry seat0 tty2 active no -\n': 'User=1000\nType='+type+'\nActive=yes\nRemote=no\nLockedHint='+locked+'\nDesktop=GNOME\nDisplay=:1\n',
  list:()=>['wayland-0','wayland-0.lock'],stat:()=>({isSocket:()=>true,uid:1000})
});
test('logind active Wayland wins over inherited X11',()=>{
  const session=detectSession(mock());
  assert.equal(session.type,'wayland');assert.equal(session.waylandDisplay,'wayland-0');
  const e=sessionEnvironment({DISPLAY:':0'},session);
  assert.equal(e.DISPLAY,undefined);assert.equal(e.WAYLAND_DISPLAY,'wayland-0');
  assert.equal(e.DBUS_SESSION_BUS_ADDRESS,'unix:path=/run/user/1000/bus');
});
test('lock state and x11 detection',()=>{
  assert.equal(detectSession(mock('wayland','yes')).locked,true);
  assert.equal(detectSession(mock('x11')).display,':1');
});
test('headless is not silently assumed to be :0',()=>{
  assert.equal(detectSession({uid:1000,env:{},run:()=>{throw Error('no login');}}).type,'headless');
});
test('browser grant is opt-in and rejects insecure permissions and symlinks',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rmcp-grant-')),f=path.join(dir,'grant.json');
  try{
    assert.equal(localGrant(f),null);
    fs.writeFileSync(f,JSON.stringify({enabled:true,mode:'persistent'}),{mode:0o600});
    assert.equal(localGrant(f).mode,'persistent');
    fs.chmodSync(f,0o644);assert.equal(localGrant(f),null);
    fs.chmodSync(f,0o600);fs.symlinkSync(f,path.join(dir,'link'));assert.equal(localGrant(path.join(dir,'link')),null);
    fs.writeFileSync(f,JSON.stringify({enabled:true,mode:'extension',profile:'--unsafe'}));assert.equal(localGrant(f),null);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('browser extension uses separate keyring scope and safe arguments',()=>{
  const fake='x'.repeat(32);
  assert.equal(extensionToken((cmd,args)=>{assert.equal(cmd,'secret-tool');assert.ok(args.includes('remote-mcp'));assert.ok(!args.includes('transporter'));return {status:0,stdout:fake};}),fake);
  assert.equal(extensionToken(()=>({status:1,stdout:''})),undefined);
  assert.ok(argsFor({mode:'extension',profile:'Default'}).includes('--extension'));
  const args=argsFor({mode:'persistent',headless:true});
  assert.ok(args.includes('--user-data-dir'));assert.ok(args.includes('--sandbox'));assert.ok(!args.includes('--no-sandbox'));assert.ok(!args.includes('--isolated'));
});
test('browser tools never expose code, evaluation, whole-browser close or unrestricted file upload',()=>{
  for(const n of ['browser_evaluate','browser_run_code','browser_run_code_unsafe','browser_close','browser_file_upload','browser_network_requests'])assert.equal(allowedTool(n),false,n);
  for(const n of ['browser_navigate','browser_snapshot','browser_click','browser_type','browser_tabs'])assert.equal(allowedTool(n),true,n);
});
test('Wayland status and screenshot use explicit authorization error when no local enrollment',async()=>{
  if(detectSession().type!=='wayland')return;
  const c=desktopConn();const r=await c.callTool('desktop_display_info',{});
  assert.equal(r.structuredContent.platform,'linux-wayland');
  if(r.structuredContent.authorization==='required'){
    const shot=await c.callTool('desktop_screenshot',{});
    assert.equal(shot.isError,true);
    assert.match(shot.content[0].text,/authorize|connected|local/i);
  }
});


test('file upload is explicitly scoped; symlink escape and non-HTTP navigation rejected',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rmcp-upload-'));
  const permitted=path.join(dir,'project'),outside=path.join(dir,'outside.txt');
  try{
    fs.mkdirSync(permitted);fs.writeFileSync(outside,'fixture');
    const safe=path.join(permitted,'answer.cpp');fs.writeFileSync(safe,'int main(){}');
    const link=path.join(permitted,'link');fs.symlinkSync(outside,link);
    const grant={uploadRoots:[permitted]};
    assert.ok(allowedTool('browser_file_upload',grant));
    assert.doesNotThrow(()=>checkBrowserArgs('browser_file_upload',{paths:[safe]},grant));
    assert.throws(()=>checkBrowserArgs('browser_file_upload',{paths:[outside]},grant),/outside/);
    assert.throws(()=>checkBrowserArgs('browser_file_upload',{paths:[link]},grant),/outside/);
    assert.throws(()=>checkBrowserArgs('browser_file_upload',{paths:[safe]},{}),/allowlist/);
    assert.throws(()=>checkBrowserArgs('browser_navigate',{url:'file:///tmp/test'}),/HTTP/);
    assert.throws(()=>checkBrowserArgs('browser_take_screenshot',{filename:'/tmp/x.png'}),/output/);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
