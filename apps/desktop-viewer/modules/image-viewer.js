export const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
export function imagePoint(rect, x, y) {
  if (!(rect.width > 0 && rect.height > 0)) return null;
  const nx = (x - rect.left) / rect.width, ny = (y - rect.top) / rect.height;
  return nx >= 0 && nx <= 1 && ny >= 0 && ny <= 1 ? { x: nx, y: ny } : null;
}
export function createViewer(stage, img, output) {
  let scale=1, left=0, top=0, fitted=true, width=0, height=0;
  const fitScale=()=>Math.min(1, stage.clientWidth/width || 1, stage.clientHeight/height || 1);
  function paint() {
    if (!width || !height) return;
    const aw=stage.clientWidth, ah=stage.clientHeight, w=width*scale, h=height*scale;
    left=w<=aw?(aw-w)/2:clamp(left,aw-w,0);
    top=h<=ah?(ah-h)/2:clamp(top,ah-h,0);
    img.style.width=width+'px'; img.style.height=height+'px';
    img.style.transform='translate('+left+'px,'+top+'px) scale('+scale+')';
    output.textContent=Math.round(scale*100)+'%';
  }
  function fit(){fitted=true;scale=fitScale();paint()}
  function zoom(next,x=stage.clientWidth/2,y=stage.clientHeight/2){
    if(!width||!height)return;
    fitted=false;next=clamp(next,fitScale(),Math.max(4,fitScale()));
    left=x-(x-left)*next/scale;top=y-(y-top)*next/scale;scale=next;paint();
  }
  const observer=new ResizeObserver(()=>fitted?fit():paint());
  observer.observe(stage);
  return {
    setSize(w,h){const changed=w!==width||h!==height;width=w;height=h;if(changed||fitted)fit();else paint()},
    fit, zoom, get scale(){return scale},
    toggle(x,y){if(scale>fitScale()*1.05)fit();else zoom(Math.max(1,fitScale()*2),x,y)},
    pan(dx,dy){fitted=false;left+=dx;top+=dy;paint()},
    local(x,y){const r=stage.getBoundingClientRect();return [x-r.left-stage.clientLeft,y-r.top-stage.clientTop]},
    point(x,y){return imagePoint(img.getBoundingClientRect(),x,y)},
    close(){observer.disconnect()},
  };
}
