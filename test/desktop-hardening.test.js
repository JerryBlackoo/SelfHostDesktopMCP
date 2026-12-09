import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFocusWindow } from '../agent/desktop/platforms/linux-x11.js';
import { stripForwardedPresentation } from '../gateway/mcp-apps/presentation.js';

test('focus returns only after X11 confirms it and does not use a blocking sync or screenshot', async () => {
  const calls=[], ids=['99','99','42'];
  const f=makeFocusWindow(async(args,timeout)=>{
    calls.push([args,timeout]); return args[0]==='getactivewindow'?ids.shift():'';
  },{wait:async()=>{}});
  await f('0x2a');
  assert.deepEqual(calls.map(([args])=>args),[
    ['getactivewindow'],['getwindowgeometry','42'],['windowactivate','42'],['getactivewindow'],['getactivewindow'],
  ]);
  assert.ok(calls.every(([,ms])=>ms<=850));
});
test('focus rejects unsafe IDs and an unconfirmed or timed-out activation', async () => {
  const f=makeFocusWindow(async()=> '99',{wait:async()=>{},attempts:2});
  await assert.rejects(f('--sync'),{code:'INVALID_ARGUMENT'});
  await assert.rejects(f('42'),{code:'WINDOW_FOCUS_NOT_CONFIRMED'});
  const slow=makeFocusWindow(async(args)=>{
    if(args[0]==='windowactivate') throw Object.assign(new Error('slow'),{code:'TIMEOUT'});
    return '99';
  });
  await assert.rejects(slow('42'),{code:'WINDOW_FOCUS_TIMEOUT'});
});
test('forwarded tools cannot bind an unserved widget, but auth and visibility survive',()=>{
  const input={content:[{type:'text',text:'actual data'}],_meta:{ ui:{resourceUri:'ui://remote/example',visibility:['app']},'ui/resourceUri':'ui://remote/example','openai/outputTemplate':'ui://remote/example','openai/widgetCSP':{},'openai/resultCanProduceWidget':true,'mcp/www_authenticate':['placeholder']}};
  assert.deepEqual(stripForwardedPresentation(input),{ content:input.content,_meta:{ui:{visibility:['app']},'mcp/www_authenticate':['placeholder']} });
  assert.equal(input._meta.ui.resourceUri,'ui://remote/example');
});
