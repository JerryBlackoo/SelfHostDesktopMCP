// Live test: no real account, Chrome profile, secret or external URL.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
const realHome=os.homedir();
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'rmcp-browser-live-'));
const config=path.join(tmp,'.config','remote-mcp'),root=path.join(tmp,'.local','share','remote-mcp','browser');
fs.mkdirSync(config,{recursive:true,mode:0o700});fs.mkdirSync(root,{recursive:true,mode:0o700});
const grant=path.join(config,'browser-runtime.json');
const saveGrant=()=>fs.writeFileSync(grant,JSON.stringify({enabled:true,mode:'persistent',headless:true}),{mode:0o600});
saveGrant();
const pinned=path.join(realHome,'.local','share','transporter','browser-mcp');
fs.symlinkSync(pinned,path.join(root,'dependencies'),'dir');
const srv=http.createServer((req,res)=>{
 if(req.url==='/set')res.setHeader('Set-Cookie','rmcp_fixture=persisted; Max-Age=3600; Path=/; SameSite=Lax');
 res.setHeader('content-type','text/html');
 const state=req.headers.cookie?.includes('rmcp_fixture=persisted')?'cookie-persisted':'cookie-not-set';
 res.end('<html><body><h1>Remote MCP local fixture</h1><p>'+state+'</p><button onclick="this.textContent=\'clicked\'">Test button</button><input aria-label="Test field"></body></html>');
});
await new Promise(r=>srv.listen(0,'127.0.0.1',r));
const base='http://127.0.0.1:'+srv.address().port;
let client;
async function connect(){
 const env={HOME:tmp,PATH:process.env.PATH,LANG:process.env.LANG||'C.UTF-8'};
 const transport=new StdioClientTransport({command:process.execPath,args:[path.resolve('agent/browser/launcher.js')],env,stderr:'inherit'});
 client=new Client({name:'rmcp-live-test',version:'1.0.0'});
 await client.connect(transport);
}
const text=r=>r.content.filter(c=>c.type==='text').map(c=>c.text).join('\n');
async function call(name,args={}){
 const r=await client.callTool({name,arguments:args},undefined,{timeout:60000});
 if(r.isError)throw Error(name+': '+text(r).slice(0,500));return text(r);
}
try{
 await connect();const names=(await client.listTools()).tools.map(t=>t.name);
 assert.ok(names.includes('browser_navigate'));assert.ok(names.includes('browser_snapshot'));
 assert.ok(!names.includes('browser_evaluate'));assert.ok(!names.includes('browser_file_upload'));
 await call('browser_navigate',{url:base+'/set'});
 await call('browser_navigate',{url:base+'/read'});
 let snap=await call('browser_snapshot');assert.match(snap,/Remote MCP local fixture/);assert.match(snap,/cookie-persisted/);
 const ref=/button "Test button" \[ref=([^\]]+)\]/.exec(snap)?.[1];
 assert.ok(ref,'button ref missing');await call('browser_click',{target:ref});assert.match(await call('browser_snapshot'),/clicked/);
 fs.writeFileSync(path.join(root,'paused'),'');
 const denied=await client.callTool({name:'browser_snapshot',arguments:{}});
 assert.equal(denied.isError,true);assert.match(text(denied),/paused/);fs.unlinkSync(path.join(root,'paused'));
 await call('browser_snapshot');
 await client.close();client=null;
 await connect();await call('browser_navigate',{url:base+'/read'});
 assert.match(await call('browser_snapshot'),/cookie-persisted/);
 fs.unlinkSync(grant);
 const revoked=await client.callTool({name:'browser_snapshot',arguments:{}});
 assert.equal(revoked.isError,true);assert.match(text(revoked),/revoked/);
 console.log('PASS: live Chrome launch, tool allowlist, navigation, click, pause/resume, cookie persistence after MCP reconnect, revoke.');
}finally{
 await client?.close().catch(()=>{});
 await new Promise(r=>srv.close(r));fs.rmSync(tmp,{recursive:true,force:true});
}
