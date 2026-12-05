import { createViewer } from './modules/image-viewer.js';
import { bridge } from './modules/host-bridge.js';

const $ = id => document.getElementById(id);
const stage = $('stage'), img = $('screen'), status = $('status');
const scaleOutput = {set textContent(text) { $('fit').textContent = '适应 · ' + text; }};
const viewer = createViewer(stage,img,scaleOutput);
let frame, selectedDevice, fixture=false, busy=false, dead=false, large=false;
let download, expiryTimer, lastTap=0, pinching=false;
const pointers=new Map();
function pending(message){status.textContent=message;if(!frame)$('placeholder').textContent=message}
function buttons(){
  $('fit').hidden=!large;$('zoom').disabled=!frame;
  $('zoom').textContent=large?'缩回':'放大';
  $('zoom').setAttribute('aria-expanded',String(large));
  $('refresh').disabled=busy||!selectedDevice||fixture;
  $('download').disabled=busy||fixture||!selectedDevice||!frame;
}
function setLarge(open,{reset=true}={}){
  large=open;stage.dataset.large=String(open);buttons();
  if(reset)requestAnimationFrame(()=>{if(large!==open)return;viewer.fit();if(open)viewer.zoom(viewer.scale*1.45);});
}
function forgetDownload(){
  clearTimeout(expiryTimer);download=null;
  $('save').hidden=true;$('save').removeAttribute('href');delete $('save').dataset.useBrowser;
}
function shotSource(r){
  const v=r?._meta?.screenshot??r?.content?.find?.(c=>c.type==='image');
  const src=v?.data?'data:'+v.mimeType+';base64,'+v.data:r?.structuredContent?.image_data_url;
  return typeof src==='string'&&/^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(src)?src:null;
}
function receive(r){
  const s=r?.structuredContent??{}, src=shotSource(r);
  if(s.device_id)selectedDevice=s.device_id;
  if(!src||r?.isError||s.status&&s.status!=='ok'){
    pending(s.message||({offline:'电脑离线',no_display:'没有图形会话',too_large:'原图超过体积限制'})[s.status]||'未收到截图，请刷新重试。');
    buttons();return false;
  }
  frame={src}; fixture=s.source==='fixed_test';
  $('meta').textContent=s.width&&s.height?s.width+' × '+s.height:'截图';
  if(s.width>0&&s.height>0)stage.style.setProperty('--ratio',String(s.width/s.height));
  status.textContent='';
  img.onload=()=>{
    stage.style.setProperty('--ratio',String(img.naturalWidth/img.naturalHeight));
    viewer.setSize(img.naturalWidth,img.naturalHeight);
    img.hidden=false;$('placeholder').hidden=true;
  };
  img.src=src;if(img.complete&&img.naturalWidth)img.onload();
  buttons();return true;
}
function teardown(){dead=true;forgetDownload();viewer.close();}
const host=bridge(receive,pending,teardown,()=>{});

async function refresh(original=false){
  if(busy||dead||fixture||!selectedDevice)return;
  busy=true;forgetDownload();buttons();
  pending(original?'正在准备高清 PNG…':'正在刷新…');
  try{
    const args={device_id:selectedDevice,...(original?{download:true}:{})};
    const r=await host.call('desktop_viewer_refresh',args);
    if(dead||!receive(r)||!original)return;
    const result=r?._meta?.download;
    let url;
    try{url=new URL(result?.url)}catch{}
    const expires=Date.parse(result?.expires_at);
    if(!url || url.protocol!=='https:'&&!(url.protocol==='http:'&&['localhost','127.0.0.1'].includes(url.hostname))
       || url.pathname!=='/desktop-screenshot/download' || !/^#[A-Za-z0-9_-]{43}$/.test(url.hash) || !(expires>Date.now())){
      pending('已取得 PNG，但没生成下载链接。请重试。');return;
    }
    download={url:url.href,expires};
    const link=$('save');link.href=download.url;link.hidden=false;
    pending('原图已准备好。打开浏览器即可保存，链接三分钟内仅可使用一次。');
    expiryTimer=setTimeout(()=>{forgetDownload();pending('下载链接已过期，请重新准备原图。')},expires-Date.now());
  }catch(e){if(!dead)pending(e.message||'请求失败，请重试。')}
  finally{busy=false;buttons()}
}
$('refresh').addEventListener('click',()=>refresh());
$('download').addEventListener('click',()=>refresh(true));
$('save').addEventListener('click',async e=>{
  if(!download||download.expires<=Date.now()){e.preventDefault();forgetDownload();pending('链接已过期，请重新准备原图。');return;}
  // A normal HTTPS link is the fallback for hosts without a bridge.
  if(!host.canOpen()||e.currentTarget.dataset.useBrowser==='true')return;
  e.preventDefault();
  const link=download.url;
  if(!await host.open(link)&&download?.url===link){
    // On a second tap allow the normal browser navigation instead.
    const linkEl=$('save');linkEl.dataset.useBrowser='true';
    pending('客户端未打开链接，请再点一次「打开浏览器下载」。');
  }
},{capture:false});
$('zoom').addEventListener('click',()=>{if(frame)setLarge(!large)});
$('fit').addEventListener('click',()=>viewer.fit());
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&large)setLarge(false)});
window.addEventListener('pagehide',teardown,{once:true});
img.addEventListener('error',()=>{frame=null;img.hidden=true;$('placeholder').hidden=false;pending('截图未能加载，请刷新重试。');buttons();});
function center([a,b]){return [(a.x+b.x)/2,(a.y+b.y)/2]}
function distance([a,b]){return Math.hypot(a.x-b.x,a.y-b.y)}
img.addEventListener('pointerdown',e=>{
  if(e.button!==0||!frame)return;
  if(!pointers.size)pinching=false;
  pointers.set(e.pointerId,{x:e.clientX,y:e.clientY,sx:e.clientX,sy:e.clientY,moved:false});
  img.setPointerCapture(e.pointerId);
  if(pointers.size>1){pinching=true;lastTap=0;if(!large)setLarge(true,{reset:false});}
});
img.addEventListener('pointermove',e=>{
  const p=pointers.get(e.pointerId);if(!p)return;
  const prior=[...pointers.values()].map(a=>({...a}));
  const dx=e.clientX-p.x,dy=e.clientY-p.y;p.x=e.clientX;p.y=e.clientY;
  if(Math.hypot(p.x-p.sx,p.y-p.sy)>6)p.moved=true;
  if(pointers.size===2){
    const now=[...pointers.values()], a=center(prior), b=center(now);
    if(distance(prior)>4)viewer.zoom(viewer.scale*distance(now)/distance(prior),...viewer.local(...a));
    viewer.pan(b[0]-a[0],b[1]-a[1]);
  }else if(large&&p.moved)viewer.pan(dx,dy);
});
img.addEventListener('pointercancel',e=>{pointers.delete(e.pointerId);pinching=true;lastTap=0});
img.addEventListener('pointerup',e=>{
  const p=pointers.get(e.pointerId);pointers.delete(e.pointerId);
  if(!p||p.moved||pinching)return;
  const now=Date.now();
  if(!large){setLarge(true);lastTap=now;return;}
  if(now-lastTap<340){viewer.toggle(...viewer.local(e.clientX,e.clientY));lastTap=0;}
  else lastTap=now;
});
img.addEventListener('wheel',e=>{
  if(!frame||!large&&!e.ctrlKey)return;
  e.preventDefault();if(!large)setLarge(true,{reset:false});
  viewer.zoom(viewer.scale*Math.exp(-e.deltaY/400),...viewer.local(e.clientX,e.clientY));
},{passive:false});
buttons();
