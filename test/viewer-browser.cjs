// Run after npm run build:viewer, with Playwright available.
const {chromium}=require(process.env.VIEWER_PLAYWRIGHT||'playwright');
const assert=require('node:assert/strict'), http=require('node:http'), fs=require('node:fs'), path=require('node:path');
const root=path.join(__dirname,'..');
const html=fs.readFileSync(path.join(root,'apps/desktop-viewer/dist/viewer.html'));
const data=fs.readFileSync(path.join(root,'gateway/mcp-apps/test-preview.png')).toString('base64');
(async()=>{
  const { createScreenshotDownloads }=await import('../gateway/mcp-apps/screenshot-download.js');
  let downloads, origin;
  const server=http.createServer(async(req,res)=>{
    const u=new URL(req.url,origin);
    if(await downloads.handle(req,res,u))return;
    res.setHeader('content-type','text/html');
    if(u.pathname==='/viewer')return res.end(html);
    const ticket=downloads.issue({_meta:{screenshot:{mimeType:'image/png',data}}});
    res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><iframe id="viewer" style="width:100%;height:700px;border:0"></iframe><script>'+
    'const iframe=document.querySelector("iframe");window.calls=[];function shot(ticket){return {structuredContent:{status:"ok",source:"mock",device_id:"fixture",width:480,height:270},_meta:{screenshot:{mimeType:"image/png",data:'+JSON.stringify(data)+'},download:ticket}}}'+
    'addEventListener("message",e=>{if(e.source!==iframe.contentWindow)return;const d=e.data;const send=x=>e.source.postMessage({jsonrpc:"2.0",...x},"*");if(d.method==="ui/initialize")send({id:d.id,result:{protocolVersion:d.params.protocolVersion,hostInfo:{name:"fixture",version:"1"},hostCapabilities:{},hostContext:{displayMode:"inline"}}});if(d.method==="ui/notifications/initialized")send({method:"ui/notifications/tool-result",params:shot()});if(d.method==="tools/call"){calls.push(d.params);send({id:d.id,result:shot(d.params.arguments.download?'+JSON.stringify(ticket)+':undefined)});}if(d.method==="ui/open-link")send({id:d.id,result:{isError:true}});});iframe.src="/viewer";</script>');
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r));origin='http://127.0.0.1:'+server.address().port;downloads=createScreenshotDownloads(origin);
  const browser=await chromium.launch({headless:true,executablePath:process.env.VIEWER_CHROMIUM});
  try{
    const page=await browser.newPage({viewport:{width:390,height:850},isMobile:true,hasTouch:true,acceptDownloads:true});
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.goto(origin);const frame=page.frameLocator('#viewer'),img=frame.locator('#screen'),stage=frame.locator('#stage');
    await img.waitFor({state:'visible',timeout:8000});
    const compact=await stage.boundingBox();
    await img.tap();await frame.getByText('缩回',{exact:true}).waitFor();
    assert.ok((await stage.boundingBox()).height>compact.height);
    const cdp=await page.context().newCDPSession(page),rect=await img.boundingBox();
    const crop={x:Math.round(compact.x+compact.width/2),y:Math.round(rect.y+rect.height/2)};
    const touch=d=>[{x:crop.x-d,y:crop.y,id:1},{x:crop.x+d,y:crop.y,id:2}];
    const before=await img.evaluate(el=>el.style.transform);
    await cdp.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:touch(25)});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:touch(70)});
    await cdp.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    assert.notEqual(await img.evaluate(el=>el.style.transform),before);
    await frame.getByText('缩回',{exact:true}).tap();
    await frame.getByText('放大',{exact:true}).waitFor();
    assert.ok(Math.abs((await stage.boundingBox()).height-compact.height)<2);
    assert.deepEqual(await page.evaluate(()=>calls),[]);
    assert.equal(await frame.locator('#control, #fullscreen, #kbd-toggle, #live').count(),0);
    await frame.getByText('下载原图',{exact:true}).tap();
    const link=frame.getByText('打开浏览器下载',{exact:true});
    await link.waitFor();
    assert.deepEqual(await page.evaluate(()=>({name:calls[0].name,arguments:calls[0].arguments})),{name:'desktop_viewer_refresh',arguments:{device_id:'fixture',download:true}});
    await link.tap();await frame.getByText('客户端未打开链接',{exact:false}).waitFor();
    const opened=page.context().waitForEvent('page',{timeout:7000});
    await link.tap();const external=await opened;
    await external.getByRole('button',{name:'下载 PNG'}).waitFor();
    const file=external.waitForEvent('download',{timeout:7000});await external.getByRole('button',{name:'下载 PNG'}).click();
    assert.equal((await file).suggestedFilename(),'remote-desktop.png');
    assert.deepEqual(errors,[]);
    console.log('PASS Chromium: compact viewer, enlarge/pinch/collapse, no desktop actions, external one-time PNG download.');
  }finally{await browser.close();server.close()}
})().catch(e=>{console.error(e);process.exitCode=1;process.exit(1)});
