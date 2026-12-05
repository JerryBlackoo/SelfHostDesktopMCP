// Run after npm run build:viewer with Playwright installed, or set VIEWER_PLAYWRIGHT to its module path.
const { chromium } = require(process.env.VIEWER_PLAYWRIGHT || 'playwright');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const root = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'apps/desktop-viewer/dist/viewer.html'));
const data = fs.readFileSync(path.join(root, 'gateway/mcp-apps/test-preview.png')).toString('base64');
const mock = String.raw`<iframe id="viewer" style="box-sizing:border-box;width:100%;height:880px;border:0"></iframe><script>
const iframe=document.getElementById('viewer');
window.state={calls:[],count:0,pending:0,max:0,fullscreen:false};
function frame(n){return {structuredContent:{status:'ok',source:'mock',tool:'desktop_screenshot',frame_id:'frame-'+n,device_id:'fixture',device_name:'Frame '+n,width:480,height:270,display_width:2880},_meta:{screenshot:{mimeType:'image/png',data:FIXTURE}}}}
addEventListener('message',e=>{
 if(e.source!==iframe.contentWindow)return; const d=e.data;
 const post=x=>e.source.postMessage({jsonrpc:'2.0',...x},'*');
 if(d.method==='ui/initialize')post({id:d.id,result:{protocolVersion:d.params.protocolVersion,hostInfo:{name:'Test host',version:'1'},hostCapabilities:{},hostContext:{displayMode:'inline',availableDisplayModes:['inline','fullscreen']}}});
 if(d.method==='ui/notifications/initialized')post({method:'ui/notifications/tool-result',params:frame(0)});
 if(d.method==='ui/request-display-mode')post({id:d.id,result:{mode:state.fullscreen?d.params.mode:'inline'}});
 if(d.method==='tools/call'){
   state.calls.push(d.params);
   if(d.params.name!=='desktop_screenshot'){post({id:d.id,result:{structuredContent:{status:'ok'}}});return}
   const n=++state.count;state.pending++;state.max=Math.max(state.max,state.pending);
   setTimeout(()=>{state.pending--;post({id:d.id,result:frame(n)})},900);
 }
});iframe.src='/viewer';
</script>`.replace('FIXTURE', JSON.stringify(data));
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(req.url === '/viewer' ? html : '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">' + mock);
});
(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const browser = await chromium.launch({ headless: true, executablePath: process.env.VIEWER_CHROMIUM });
  try {
    const page = await browser.newPage({viewport:{width:390,height:900},isMobile:true,hasTouch:true,acceptDownloads:true});
    const errors = []; page.on('pageerror', e => errors.push(e.message));
    await page.goto('http://127.0.0.1:' + server.address().port);
    const f = page.frameLocator('#viewer');
    const img = f.locator('#screen'), status = f.locator('#status'), viewer = f.locator('#desktop-viewer');
    const countInputs = () => page.evaluate(() => state.calls.filter(r => /desktop_(mouse|keyboard)/.test(r.name)).length);
    await img.waitFor({state:'visible',timeout:7000});
    await img.tap(); await f.locator('#zoom-tools').waitFor();
    assert.equal(await countInputs(),0,'view tap must not click remotely');
    await f.locator('#fullscreen').tap();
    await f.locator('#help').filter({hasText:'已打开组件内大图'}).waitFor();
    await page.evaluate(()=>{state.fullscreen=true});
    await f.locator('#fullscreen').tap();
    await f.getByText('退出全屏').waitFor();
    await f.getByText('退出全屏').tap();
    await f.locator('#original').tap();
    await f.locator('#save').waitFor();
    const download = page.waitForEvent('download');
    await f.locator('#save').tap();
    assert.equal((await download).suggestedFilename(),'remote-desktop.png');
    assert.ok(await page.evaluate(()=>state.calls.some(r=>r.name==='desktop_screenshot'&&r.arguments.format==='png'&&r.arguments.max_width===2880&&r.arguments.target==='ui')));
    await f.locator('#control').tap();
    await f.locator('#stop').waitFor();
    const cdp = await page.context().newCDPSession(page);
    const r = await img.boundingBox();
    const cx = Math.round(r.x+r.width/2),cy=Math.round(r.y+r.height/2);
    const touches = (span) => [{x:cx-span,y:cy,id:1},{x:cx+span,y:cy,id:2}];
    const zoomBefore = await f.locator('#zoom-label').textContent();
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:touches(24)});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:touches(65)});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    assert.notEqual(await f.locator('#zoom-label').textContent(),zoomBefore,'pinch should visibly zoom');
    assert.equal(await countInputs(),0,'pinch must not click or drag remote desktop');
    await page.touchscreen.tap(cx,cy);
    await page.waitForFunction(()=>state.calls.some(r=>r.name==='desktop_mouse_click'));
    const click = await page.evaluate(()=>state.calls.find(r=>r.name==='desktop_mouse_click').arguments);
    assert.ok(click.x>=0&&click.x<=1&&click.y>=0&&click.y<=1&&click.frame_id);
    await f.locator('#stop').tap();
    await f.locator('#mode-label').filter({hasText:'查看模式'}).waitFor();
    const start = await page.evaluate(()=>state.count);
    await f.locator('#live').tap();
    await page.waitForFunction(n=>state.count>=n+3,start,{timeout:11000});
    await status.filter({hasText:'Frame '+(start+3)}).waitFor();
    assert.equal(await page.evaluate(()=>state.max),1);
    await f.locator('#live').tap();
    const ended = await page.evaluate(()=>state.count);
    await page.waitForTimeout(1200);
    assert.equal(await page.evaluate(()=>state.count),ended);
    await page.setViewportSize({width:800,height:450});
    assert.equal(await viewer.evaluate(x=>x.scrollWidth<=document.documentElement.clientWidth),true);
    assert.deepEqual(errors,[]);
    console.log('PASS Chromium: phone viewport, safe tapping and pinching, fullscreen fallback and acceptance, PNG download, frame-bound control and stop, serial polling, landscape.');
  } finally { await browser.close(); server.close(); }
})().catch(e=>{ console.error(e);server.close();process.exitCode=1; });
