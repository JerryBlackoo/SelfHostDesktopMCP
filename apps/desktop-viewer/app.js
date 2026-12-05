import { createViewer } from './modules/image-viewer.js';
import { bridge } from './modules/host-bridge.js';

const $=id=>document.getElementById(id);
const root=$('desktop-viewer'), stage=$('stage'), img=$('screen');
const viewer=createViewer(stage,img,$('zoom-label'));
let frame=null, fixture=false, busy=false, acting=false, controlling=false, dead=false, hostFullscreen=false;
let stream=false, cycles=0, timer, tapTimer, lastTap, cancelled=false, multitouch=false;
let selectedDevice, objectUrl, exportVersion=0;
const pointers=new Map();
const status=text=>{$('status').textContent=text};
const note=text=>{$('help').textContent=text};
const resize=()=>requestAnimationFrame(()=>viewer.fit());
function setDetail(on){
  root.dataset.detail=String(on); $('zoom-tools').hidden=!on;
  $('detail').textContent=on?'收起大图':'查看大图';
  if(on)resize();
}
function setHostMode(mode){
  hostFullscreen=mode==='fullscreen'; root.dataset.hostFullscreen=String(hostFullscreen);
  $('fullscreen').textContent=hostFullscreen?'退出全屏':'全屏';
  if(hostFullscreen)setDetail(true);
}
function controls(){
  const real=!!frame&&!fixture;
  $('refresh').disabled=busy||acting||(!frame&&!selectedDevice&&!fixture);
  $('detail').disabled=!frame; $('fullscreen').disabled=!frame;
  $('live').disabled=!stream&&(!real||busy||acting); $('live-options').hidden=!real; $('rate-options').hidden=!real;
  $('original').disabled=!real||busy||acting;
  $('control').hidden=controlling; $('control').disabled=!real||busy||acting;
  $('stop').hidden=!controlling; $('kbd-toggle').hidden=!controlling; $('pointer-options').hidden=!controlling;
  root.dataset.mode=controlling?'control':'view';
  $('mode-label').textContent=controlling?'控制模式':'查看模式';
  $('live').setAttribute('aria-pressed',String(stream)); $('live').textContent=stream?'停止刷新':'连续刷新';
}
function safeView(){
  controlling=false; cancelled=true; clearTimeout(tapTimer);lastTap=null;
  $('kbd-form').hidden=true; $('kbd-toggle').setAttribute('aria-pressed','false');$('kbd-input').value='';
  controls();
}
function pending(message){status(message);if(!frame)$('placeholder').textContent=message}
function shotData(r){
  const s=r?.structuredContent??{}, m=r?._meta?.screenshot;
  const item=r?.content?.find?.(x=>x.type==='image');
  const v=m?.data?m:item;
  const src=v?.data?'data:'+v.mimeType+';base64,'+v.data:s.image_data_url;
  return typeof src==='string'&&/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(src)?src:null;
}
function receive(r){
  const s=r?.structuredContent??{};
  if(s.device_id) selectedDevice=s.device_id;
  const src=shotData(r);
  if(!src||r?.isError||s.status&&s.status!=='ok'){
    stopLive();safeView();
    if(frame)status('当前画面未更新');
    else pending(s.message||({offline:'电脑离线',no_display:'没有图形会话',too_large:'截图超过体积限制'})[s.status]||'未收到可显示的截图');
    if(frame)note(s.message||'刷新失败，已退回查看模式。可以手动刷新重试。');
    return false;
  }
  fixture=s.source==='fixed_test';
  frame={src,id:s.frame_id,device:s.device_id,displayWidth:s.display_width,monitor:s.monitor_id};
  if(fixture)safeView();
  const when=s.captured_at?String(s.captured_at).replace('T',' ').replace('+08:00',' (UTC+8)'):'';
  const kind=src.startsWith('data:image/png')?'PNG':'JPEG';
  status(fixture?'固定测试图 · 非实时桌面':(s.device_name||s.device_id||'远程桌面'));
  $('meta').textContent=[s.width&&s.height?s.width+' × '+s.height:'',kind,when].filter(Boolean).join(' · ');
  img.onload=()=>{viewer.setSize(img.naturalWidth,img.naturalHeight);img.hidden=false;$('placeholder').hidden=true;};
  img.src=src;
  if(img.complete&&img.naturalWidth)img.onload();
  controls();
  return true;
}
function teardown(){dead=true;stopLive();safeView();viewer.close();if(objectUrl)URL.revokeObjectURL(objectUrl)}
const host=bridge(receive,pending,teardown,setHostMode);

img.addEventListener('error',()=>{
  frame=null; img.hidden=true; $('placeholder').hidden=false; stopLive();safeView();
  pending('已收到截图，但客户端无法加载。请刷新重试。');
});
$('detail').addEventListener('click',()=>setDetail(root.dataset.detail!=='true'));
$('fullscreen').addEventListener('click',async()=>{
  if(!frame)return;
  const desired=hostFullscreen?'inline':'fullscreen';
  setDetail(desired==='fullscreen');
  const mode=await host.display(desired);
  setHostMode(mode);
  if(desired==='fullscreen'&&mode!=='fullscreen')note('这个客户端未进入全屏，已打开组件内大图。可以双指缩放或用 ＋／−。');
});
$('zoom-in').addEventListener('click',()=>viewer.zoom(viewer.scale*1.4));
$('zoom-out').addEventListener('click',()=>viewer.zoom(viewer.scale/1.4));
$('fit').addEventListener('click',()=>viewer.fit());
$('actual').addEventListener('click',()=>viewer.zoom(1));

function snapshotArgs(tier){
  if(tier==='original')return {format:'png',max_width:Math.min(4096,frame?.displayWidth||4096)};
  if(tier==='live')return $('quality').value==='detail'?{format:'jpeg',quality:80,max_width:1600}:{format:'jpeg',quality:72,max_width:1280};
  return {format:'jpeg',quality:85,max_width:1800};
}
async function refresh(tier='manual'){
  if(busy||acting||dead)return false;
  if(!fixture&&!selectedDevice)return false;
  busy=true;controls();
  if(tier!=='live')status(tier==='original'?'正在获取高清 PNG…':'正在刷新截图…');
  const device=selectedDevice;
  try{
    const args=fixture?{}:{device_id:device,target:'ui',...snapshotArgs(tier)};
    const result=await host.call(fixture?'preview_screenshot':'desktop_screenshot',args);
    if(dead||device!==selectedDevice||tier==='live'&&!stream)return false;
    const ok=receive(result);
    if(ok&&tier==='original'){
      await setDownload(frame.src);
      if(!frame.src.startsWith('data:image/png'))note('设备没有返回 PNG，保存按钮保留当前返回格式。');
      else note('高清 PNG 已准备好。可点「保存已获取的图」；是否允许下载由当前客户端决定。');
    }
    return ok;
  }catch(e){
    if(!dead){stopLive();safeView();status('截图请求失败');note(e.message||'请手动刷新重试。');}
    return false;
  }finally{busy=false;controls();}
}
async function setDownload(src){
  const version=++exportVersion;
  // Decode privately into a Blob; no server upload or external image URL.
  const [prefix,data]=src.split(',',2);
  const mime=prefix.startsWith('data:image/png')?'image/png':'image/jpeg';
  const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0));
  if(dead||version!==exportVersion)return;
  if(objectUrl)URL.revokeObjectURL(objectUrl);
  objectUrl=URL.createObjectURL(new Blob([bytes],{type:mime}));
  const save=$('save');
  save.href=objectUrl;save.download='remote-desktop.'+(mime==='image/png'?'png':'jpg');save.hidden=false;
}
$('original').addEventListener('click',()=>{stopLive();refresh('original')});
$('refresh').addEventListener('click',()=>refresh());

function stopLive(){stream=false;clearTimeout(timer);controls()}
function tick(){
  if(!stream||dead||document.hidden){stopLive();return}
  timer=setTimeout(async()=>{
    if(!stream||document.hidden){stopLive();return}
    if(!busy&&!acting){if(++cycles>60){stopLive();note('连续刷新已到上限，可手动重新开启。');return}await refresh('live');}
    if(stream)tick();
  },Number($('rate').value));
}
$('live').addEventListener('click',()=>{if(stream){stopLive();return}stream=true;cycles=0;controls();tick()});
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopLive()});
window.addEventListener('pagehide',teardown,{once:true});

$('control').addEventListener('click',async()=>{
  if(!frame?.id||fixture||busy||acting)return;
  acting=true;controls();
  try{
    const r=await host.call('desktop_control_start',{device_id:frame.device});
    if(!dead&&!r?.isError&&r?.structuredContent?.status==='ok'){
      controlling=true;note('控制模式已开启。双指缩放不会发送远端指令。');
    }else note(r?.structuredContent?.message||'无法开启远程控制。');
  }catch(e){note(e.message)}finally{acting=false;controls();}
});
$('stop').addEventListener('click',async()=>{
  const device=frame?.device||selectedDevice;
  safeView();stopLive();
  try{
    const r=await host.call('desktop_control_stop',{device_id:device});
    note(r?.isError?'已退出本组件控制模式，但远端停止未确认。':'已停止远程控制。');
  }catch{note('已退出本组件控制模式，但远端停止未确认。')}
});
async function action(tool,args,bound=frame){
  if(dead||!controlling||!bound?.id||bound!==frame||acting||busy||fixture)return;
  acting=true;controls();
  try{
    const r=await host.call(tool,{...args,device_id:bound.device,frame_id:bound.id,...(bound.monitor?{monitor_id:bound.monitor}:{})});
    if(r?.isError||r?.structuredContent?.status!=='ok'){
      safeView();stopLive();note(r?.structuredContent?.message||'远程操作失败，已退回查看模式。');return;
    }
  }catch(e){safeView();stopLive();note(e.message||'远程操作失败');return}
  finally{acting=false;controls()}
  if(controlling&&!stream)await refresh();
}
$('kbd-toggle').addEventListener('click',()=>{if(!controlling)return;const f=$('kbd-form');f.hidden=!f.hidden;$('kbd-toggle').setAttribute('aria-pressed',String(!f.hidden));if(!f.hidden)$('kbd-input').focus()});
$('kbd-form').addEventListener('submit',e=>{e.preventDefault();const t=$('kbd-input').value;if(!t||!controlling||acting||busy)return;$('kbd-input').value='';action('desktop_keyboard_type',{text:t})});
$('kbd-enter').addEventListener('click',()=>action('desktop_keyboard_press',{key:'Return'}));

function center([a,b]){return[(a.x+b.x)/2,(a.y+b.y)/2]}
function dist([a,b]){return Math.hypot(a.x-b.x,a.y-b.y)}
img.addEventListener('pointerdown',e=>{
  if(e.button!==0||!frame)return;
  if(!pointers.size){cancelled=false;multitouch=false;}
  const p={x:e.clientX,y:e.clientY,sx:e.clientX,sy:e.clientY,bound:frame,moved:false};
  pointers.set(e.pointerId,p);img.setPointerCapture(e.pointerId);
  if(pointers.size>1){multitouch=true;clearTimeout(tapTimer);lastTap=null;if(root.dataset.detail!=='true')setDetail(true);}
});
img.addEventListener('pointermove',e=>{
  const p=pointers.get(e.pointerId);if(!p)return;
  const prior=[...pointers.values()].map(a=>({...a}));
  const dx=e.clientX-p.x,dy=e.clientY-p.y;
  p.x=e.clientX;p.y=e.clientY;
  if(Math.hypot(p.x-p.sx,p.y-p.sy)>6)p.moved=true;
  if(pointers.size===2){
    const now=[...pointers.values()],a=center(prior),b=center(now),[cx,cy]=viewer.local(...a);
    if(dist(prior)>5)viewer.zoom(viewer.scale*dist(now)/dist(prior),cx,cy);
    viewer.pan(b[0]-a[0],b[1]-a[1]);
  }else if(!controlling&&root.dataset.detail==='true'&&p.moved)viewer.pan(dx,dy);
});
img.addEventListener('pointercancel',e=>{pointers.delete(e.pointerId);cancelled=true;clearTimeout(tapTimer);lastTap=null});
img.addEventListener('pointerup',e=>{
  const p=pointers.get(e.pointerId);pointers.delete(e.pointerId);
  if(!p||cancelled||multitouch)return;
  if(!controlling){
    if(p.moved)return;
    if(root.dataset.detail!=='true'){setDetail(true);return}
    const now=Date.now();
    if(lastTap&&now-lastTap.time<320&&Math.hypot(lastTap.x-p.x,lastTap.y-p.y)<32){viewer.toggle(...viewer.local(p.x,p.y));lastTap=null}
    else lastTap={time:now,x:p.x,y:p.y};
    return;
  }
  if(busy||acting||p.bound!==frame)return;
  const start=viewer.point(p.sx,p.sy),end=viewer.point(e.clientX,e.clientY);
  if(!start||!end)return;
  const mode=$('pointer').value;
  if(mode==='move'){action('desktop_mouse_move',end,p.bound);return}
  if(mode==='scroll'){
    if(p.moved)action('desktop_mouse_scroll',{...start,dx:Math.round((p.sx-e.clientX)/35),dy:Math.round((p.sy-e.clientY)/35)},p.bound);
    return;
  }
  if(p.moved){clearTimeout(tapTimer);lastTap=null;action('desktop_mouse_drag',{...start,x2:end.x,y2:end.y,button:'left'},p.bound);return}
  const now=Date.now();
  if(lastTap?.bound===p.bound&&now-lastTap.time<300&&Math.hypot(lastTap.x-p.x,lastTap.y-p.y)<24){
    clearTimeout(tapTimer);lastTap=null;action('desktop_mouse_click',{...end,button:'left',click_count:2},p.bound);
  }else{
    clearTimeout(tapTimer);
    lastTap={time:now,x:p.x,y:p.y,bound:p.bound};
    tapTimer=setTimeout(()=>{lastTap=null;action('desktop_mouse_click',{...end,button:'left',click_count:1},p.bound)},300);
  }
});
img.addEventListener('wheel',e=>{
  if(!frame)return;
  if(!controlling||e.ctrlKey){
    if(e.ctrlKey||root.dataset.detail==='true'){e.preventDefault();viewer.zoom(viewer.scale*Math.exp(-e.deltaY/400),...viewer.local(e.clientX,e.clientY))}
    return;
  }
  const p=viewer.point(e.clientX,e.clientY);if(!p)return;
  e.preventDefault();if(!e.deltaY&&!e.deltaX)return;
  action('desktop_mouse_scroll',{...p,dy:Math.sign(e.deltaY),dx:Math.sign(e.deltaX)});
},{passive:false});
controls();
