import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadPolicy } from '../../agent/policy.js';
import { runBatch } from '../../agent/batch.js';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(),'batch-'));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const root = path.join(base,'project');
  fs.mkdirSync(root);
  const at = name => path.join(root, name);
  fs.writeFileSync(at('a.txt'),'张锐\nline2\nline3');
  fs.writeFileSync(at('package.json'),'{"scripts":{"test":"node --test"}}');
  fs.writeFileSync(at('private'),'REDACT');
  fs.writeFileSync(path.join(base,'outside'),'outside');
  fs.symlinkSync(at('private'),at('secret'));
  fs.symlinkSync(path.join(base,'outside'),at('escape'));
  fs.mkdirSync(at('test'));
  fs.mkdirSync(at('.git'));
  fs.writeFileSync(path.join(base,'policy.json'),JSON.stringify({ allowed_paths:[base], blocked_paths:[at('private')] }));
  const controller = new AbortController();
  const calls = [];
  let active = 0, peak = 0;
  const ctx = {
    policy: loadPolicy(path.join(base,'policy.json')), signal: controller.signal,
    enabled:new Set(['read_file','list_directory','get_file_info','start_process']),
    async call(name, args) {
      calls.push({name,args});
      active++;
      peak = Math.max(peak,active);
      await sleep(3);
      active--;
      let text;
      if (name === 'read_file') {
        const lines = fs.readFileSync(args.path,'utf8').split('\n');
        const page = lines.slice(args.offset,args.offset+args.length);
        text = '[Reading '+page.length+' lines from line '+args.offset+' (total: '+lines.length+' lines, '+
          (lines.length - page.length - args.offset)+' remaining)]\n\n'+page.join('\n');
      } else if (name === 'list_directory') text = '[DIR] test\n[FILE] package.json\n[FILE] private\n[FILE] a.txt';
      else if (name === 'start_process') text = '## main\n M file.js\n?? hidden.txt';
      else text = 'size: 17';
      return {content:[{type:'text',text}]};
    },
  };
  const run = async (args, name='read_files_batch') => JSON.parse((await runBatch(ctx,name,args)).content[0].text);
  return { root, at, call:run, ctx, calls, controller, peak:()=>peak };
}
test('ordered pages, version revalidation, Unicode byte budget and partial errors',async t => {
  const { call, at, calls, peak } = fixture(t);
  const file = {path:at('a.txt'),length:1};
  const first = await call({files:[file,{path:at('private')},{path:at('secret')},{path:at('missing')}]});
  assert.equal(first.totalBytes,6);
  assert.equal(first.files[0].content,'张锐');
  assert.equal(first.files[0].nextOffset,1);
  assert.deepEqual(first.files.slice(1).map(f=>f.error),['POLICY_DENIED','POLICY_DENIED','NOT_FOUND']);
  assert.equal(calls.length,1);
  const version = first.files[0].version;
  const second = await call({files:[{...file,ifVersion:version},{...file,offset:1}]});
  assert.equal(second.files[0].unchanged,true);
  assert.equal(second.files[0].content,undefined);
  assert.equal(second.files[1].content,'line2');
  fs.writeFileSync(at('a.txt'),'new');
  const third = await call({files:[{...file,ifVersion:version}]});
  assert.equal(third.files[0].content,'new');
  const limited = await call({files:Array(20).fill(file),maxTotalBytes:7});
  assert.equal(limited.totalBytes,6);
  assert.ok(limited.files.slice(2).every(f=>f.error==='BYTE_LIMIT' && f.truncated && f.content===undefined));
  assert.ok(peak() > 1 && peak() <= 4);
});
test('typed operations reject shell, URLs, traversal, limits, nested extras and disabled tools',async t => {
  const {call,at,ctx,calls,controller} = fixture(t);
  const item = {path:at('a.txt')};
  for (const args of [{files:[]},{files:Array(21).fill(item)},{files:[{path:'https://example.com'}]},
    {files:[{path:at('.')+'/../file'}]},{files:[{...item,offset:-1}]},{files:[{...item,length:1001}]},
    {files:[{...item,options:{isUrl:true}}]},{files:[item],maxTotalBytes:262145}])
    await assert.rejects(call(args),{code:'INVALID_ARGUMENT'});
  await assert.rejects(call({operations:[{name:'start_process',command:'anything'}]},'read_only_batch'),{code:'INVALID_ARGUMENT'});
  const result = await call({operations:[{...item,name:'get_file_info'},{...item,name:'read_file'}]},'read_only_batch');
  assert.deepEqual(result.files.map(x=>x.name),['get_file_info','read_file']);
  ctx.enabled.delete('read_file');
  assert.equal((await call({files:[item]})).files[0].error,'TOOL_DISABLED');
  assert.equal(calls.length,2);
  ctx.enabled.add('read_file');
  ctx.call = async () => ({isError:true,content:[{type:'text',text:'SECRET'}]});
  const failed = await call({files:[item]});
  assert.equal(failed.files[0].error,'BACKEND_ERROR');
  assert.ok(!JSON.stringify(failed).includes('SECRET'));
  controller.abort();
  await assert.rejects(call({files:[item]}),{name:'AbortError'});
});
test('project limits all paths, filters denied names, discovers tests and requires a trusted root for git', async t => {
  const {root,call,ctx,calls} = fixture(t);
  const args = {root,gitStatus:true,files:[{path:'a.txt'},{path:'escape'}]};
  const result = await call(args,'read_project_context');
  assert.equal(result.gitError,'GIT_DISABLED');
  assert.equal(result.files[1].error,'ROOT_ESCAPE');
  assert.equal(result.files[2].path,'package.json');
  assert.deepEqual(result.testEntries,['test']);
  assert.ok(!result.directory.content.includes('private'));
  assert.ok(calls.every(c=>c.name!=='start_process'));
  ctx.trusted = [root];
  assert.deepEqual((await call(args,'read_project_context')).gitStatus,{tracked:1,untracked:1});
  assert.ok(calls.find(c=>c.name==='start_process').args.command.includes('--no-optional-locks'));
  ctx.policy.blocked_tools.push('start_process');
  assert.equal((await call(args,'read_project_context')).gitError,'POLICY_DENIED');
});
