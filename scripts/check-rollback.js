// The gateway under test uses an isolated SQLite DB for all three boots.
import path from 'node:path';
import assert from 'node:assert/strict';
import { lab } from '../test/performance/lab.js';

const previous = process.env.RMCP_BENCH_ROOT;
if (!previous || !path.isAbsolute(previous) || previous === process.cwd())
  throw Error('Set RMCP_BENCH_ROOT to the previous checkout with dependencies');
for (const agentRoot of [previous, process.cwd()]) {
  const e = await lab({ root:previous, agentRoot });
  try {
    const echo = async text => {
      const r = await e.call('echo', {text});
      assert.equal(r.body.result.content[0].text,'echo: '+text);
    };
    await e.call('device_select',{device_id:'lab'});
    await echo('before');
    await e.switchGateway(process.cwd());
    await e.call('gateway_ping');
    await echo('canary');
    if (agentRoot !== previous) await e.call('agent_ping');
    await e.switchGateway(previous);
    await echo('rollback');
    assert.equal(e.db.prepare("select count(*) as n from audit_logs where status='success' and tool='echo'").get().n,3);
    assert.equal(e.db.prepare('select count(*) as n from sessions').get().n,1);
    assert.equal(e.db.prepare('select device_id from sessions').get().device_id,'lab');
    assert.equal(e.db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
    assert.equal(e.stats().connections,3);
    console.log('PASS previous → candidate → previous with one DB/session and ' +
      (agentRoot === previous ? 'previous' : 'candidate') + ' agent');
  } finally { await e.close(); }
}
