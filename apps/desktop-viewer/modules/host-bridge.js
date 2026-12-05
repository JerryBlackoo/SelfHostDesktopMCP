import { App } from '@modelcontextprotocol/ext-apps';
export function bridge(onResult,onStatus,onTeardown,onMode) {
  const app = new App({name:'Remote Desktop Viewer',version:'2.0.0'});
  let connected=false, received=false, poll, deadline;
  const finish=()=>{clearInterval(poll);clearTimeout(deadline)};
  function result(data){if(!data)return;received=true;finish();onResult(data)}
  function legacy(){
    const o=window.openai, m=o?.toolResponseMetadata;
    const wrap=m?.mcp_tool_result??m?.call_tool_result;
    const value=wrap?.mcp_tool_result??wrap;
    if (o?.toolOutput||value?.content||value?.structuredContent||value?._meta)
      result({...value,structuredContent:value?.structuredContent??o?.toolOutput,_meta:value?._meta??m});
  }
  app.ontoolresult=result;
  app.onhostcontextchanged=ctx=>{if(ctx.displayMode)onMode(ctx.displayMode)};
  app.onteardown=async()=>{finish();window.removeEventListener('openai:set_globals',legacy);onTeardown();return {}};
  window.addEventListener('openai:set_globals',legacy);
  onStatus('正在连接 ChatGPT…');
  legacy();
  if(!received){
    poll=setInterval(legacy,150);
    deadline=setTimeout(()=>{finish();if(!received)onStatus(connected?'组件已连接，但还未收到截图。请重新调用截图工具。':'组件未能连接 ChatGPT。请刷新工具后重试。')},8000);
  }
  if(parent!==window)app.connect().then(()=>{connected=true;const mode=app.getHostContext()?.displayMode;if(mode)onMode(mode);if(!received)onStatus('组件已连接，等待截图…')}).catch(()=>{});
  return {
    async call(name,args){
      if(connected)return app.callServerTool({name,arguments:args},{timeout:12000});
      if(window.openai?.callTool)return window.openai.callTool(name,args);
      throw new Error('尚未连接到 ChatGPT 工具。');
    },
    canOpen(){return connected||typeof window.openai?.openExternal==='function'},
    async open(url){
      if(connected){
        try {const r=await app.openLink({url},{timeout:3000});if(!r.isError)return true;}catch{}
      }
      if(window.openai?.openExternal){
        try {await window.openai.openExternal({href:url});return true;}catch{}
      }
      return false;
    },
    async display(mode){
      const available=app.getHostContext()?.availableDisplayModes;
      if(connected&&(!available||available.includes(mode))){
        try { const r=await app.requestDisplayMode({mode},{timeout:1800});if(r.mode===mode)return r.mode; }catch{}
      }
      if(window.openai?.requestDisplayMode){
        try{
          const r=await Promise.race([window.openai.requestDisplayMode({mode}),new Promise(resolve=>setTimeout(resolve,1800))]);
          if((r?.mode??r?.displayMode)===mode)return mode;
        }catch{}
      }
      return app.getHostContext()?.displayMode??'inline';
    },
  };
}
