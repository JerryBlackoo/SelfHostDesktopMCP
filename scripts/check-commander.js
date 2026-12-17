// Opt-in real stdio integration, with a disposable repository and no user configuration.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { lab } from '../test/performance/lab.js';

const commander = process.env.RMCP_BENCH_COMMANDER;
if (!commander || !path.isAbsolute(commander)) throw Error('Set RMCP_BENCH_COMMANDER to the installed absolute CLI path');
const e = await lab({ commander, trustedGit: true, policy: { blocked_paths: ['~/project/private'] } });
try {
  const root = path.join(e.home,'project');
  fs.mkdirSync(root);
  execFileSync('git', ['init','--quiet',root],{env:{PATH:process.env.PATH,HOME:e.home}});
  const sample = path.join(root,'app.js');
  fs.writeFileSync(sample,'alpha\n中文\nomega\n');
  fs.writeFileSync(path.join(root,'package.json'),'{"name":"demo"}');
  fs.mkdirSync(path.join(root,'test'));
  fs.writeFileSync(path.join(root,'private'),'DO-NOT-RETURN');
  fs.symlinkSync(path.join(root,'private'), path.join(root,'alias'));
  const read = async (name,args) => {
    const r = await e.call(name,args);
    const text = r.body.result.content[0].text;
    assert.ok(!text.includes('DO-NOT-RETURN'));
    return JSON.parse(text);
  };
  const data = await read('read_project_context',{ root, files:[{ path:'app.js',length:2 }], gitStatus:true });
  assert.equal(data.files[0].content,'alpha\n中文');
  assert.equal(data.files[0].nextOffset,2);
  assert.equal(data.files[1].path,'package.json');
  assert.deepEqual(data.testEntries,['test']);
  assert.ok(data.gitStatus?.untracked >= 2, 'trusted Git summary unavailable: ' + data.gitError);
  assert.ok(!/private|alias/.test(data.directory.content));
  const { files } = await read('read_only_batch',{ operations: [
    { name:'get_file_info',path:sample }, { name:'list_directory',path:root },
    { name:'read_file',path:sample,length:2,ifVersion:data.files[0].version },
    { name:'read_file',path:sample,offset:2 }, { name:'read_file',path:path.join(root,'alias') },
    { name:'read_file',path:path.resolve('package.json') },
  ] });
  assert.match(files[0].content,/lineCount/);
  assert.match(files[1].content,/app.js/);
  assert.equal(files[2].unchanged,true);
  assert.equal(files[3].content,'omega');
  assert.equal(files[4].error,'POLICY_DENIED');
  assert.equal(files[5].error,'BACKEND_ERROR');
  const row = e.db.prepare("select * from audit_logs where tool='read_only_batch'").get();
  assert.equal(row.error_code,'POLICY_DENIED');
  assert.ok(!JSON.stringify(row).includes(sample));
  console.log('PASS real stdio, Git summary, listing, manifests, line paging, conditional reads, policy, backend restrictions and partial audit');
} finally { await e.close(); }
