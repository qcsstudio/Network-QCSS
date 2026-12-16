import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { decide, finish, schedules, windowFor } from '../bin/windows.mjs';

const today = '2026-12-17';
const at = time => Date.parse(today + 'T' + time + ':00+05:30');
const iso = ms => new Date(ms).toISOString();
const digest = 'a'.repeat(64);
const report = time => ({ version:1, releaseAuthority:false, checkedAt:iso(at(time)),
  dropped:0, blocked:[], watchDelayed:false, sources:[{id:'cisa-kev'}], gaps:['browser'] });
const windows = [
  ['0900','09:00','09:06','10:15','10:35','30 3','36 3','45 4','5 5'],
  ['1700','17:00','17:06','18:15','18:35','30 11','36 11','45 12','5 13']
];

function history(label, phase, cron, start, result='collected') {
  const run = { id:123, head_branch:'main', status:'completed', conclusion:'success',
    run_attempt:1, event:'schedule', path:'.github/workflows/qcs-public-advisory-scan.yml',
    display_title:'QCS advisory scan (' + cron + ')', head_sha:'b'.repeat(40),
    created_at:iso(start), run_started_at:iso(start+1000) };
  const record = { workflow_run:{id:run.id,head_sha:run.head_sha,head_branch:'main'},
    expired:false, digest:'sha256:' + digest, created_at:iso(start+30000), size_in_bytes:400,
    expires_at:iso(start+7*86400000) };
  const artifacts = [{ ...record, id:1001, name:['qcs-check',today,label,phase,result,1].join('-') }];
  if (result === 'collected') artifacts.push({...record, id:1002, name:'qcs-public-sources'});
  const get = async path => path.startsWith('/workflows/') ? {workflow_runs:[run]} : {artifacts};
  return { run, artifacts, get };
}

test('workflow schedules and recovery predicates agree', async () => {
  const path = import.meta.url.includes('/tools/qcs-feed-watch/') ?
    '../../../.github/workflows/qcs-public-advisory-scan.yml' : '../workflows/qcs-public-advisory-scan.yml';
  const yaml = await readFile(new URL(path,import.meta.url),'utf8');
  assert.deepEqual([...yaml.matchAll(/- cron: '([^']+)'/g)].map(m=>m[1]), [...schedules.keys()]);
  assert.ok(yaml.indexOf('id: report') < yaml.indexOf('actions/cache/save'));
  assert.doesNotMatch(yaml,/--recovery|actions: write/);
});

for (const [label, main, guard, recovery, audit, ...keys] of windows) {
  const [p,g,r,a] = keys.map(key=>key+' * * *');
  const scheduled = (cron,time) => windowFor('schedule',cron,at(time));
  const empty = async () => ({workflow_runs:[]});
  test(label + ' IST starts once and verifies the report at guard, recovery and audit',async () => {
    const launch = await decide(scheduled(p,main),at(main),empty);
    assert.equal(launch.slot,today+'-'+label);
    assert.equal(launch.skip,false);
    assert.equal(finish(launch,'success',report(main),'1002',digest).result,'collected');
    const original = history(label,'main',p,at(main));
    for (const [cron,time] of [[g,guard],[r,recovery],[a,audit]]) {
      const plan = await decide(scheduled(cron,time),at(time),original.get);
      assert.equal(plan.skip,true);
      assert.equal(plan.evidence.artifact,1002);
      assert.equal(finish(plan,'skipped').result,'verified');
    }
  });
  test(label + ' IST guard and recovery can collect independently when a previous run is missing', async () => {
    for (const [cron,time,phase] of [[g,guard,'guard'],[r,recovery,'recovery'],[a,audit,'audit']]) {
      const plan = await decide(scheduled(cron,time),at(time),empty);
      assert.equal(plan.skip,false);
      assert.equal(plan.phase,phase);
      assert.equal(finish(plan,'success',report(time),'1002',digest).result,'collected');
      const latePrimary = await decide(scheduled(p,audit),at(audit)+60000,
        history(label,phase,cron,at(time)).get);
      assert.equal(latePrimary.skip,true);
    }
    const later = await decide(scheduled(r,recovery),at(recovery),history(label,'guard',g,at(guard)).get);
    assert.equal(later.skip,true);
  });
  test(label + ' IST never skips on unrelated, expired, stale or unconfirmed evidence', async () => {
    for (const breakReceipt of [
      f=>f.run.event='push', f=>f.run.event='workflow_dispatch', f=>f.run.conclusion='failure',
      f=>f.run.head_branch='other', f=>f.run.path='other.yml', f=>f.run.run_attempt++,
      f=>f.run.created_at=iso(at(main)-86400000), f=>f.run.display_title='other',
      f=>f.artifacts.pop(), f=>f.artifacts.shift(), f=>f.artifacts[1].expired=true,
      f=>f.artifacts[0].digest='', f=>f.artifacts[1].workflow_run.head_sha='wrong',
      f=>f.artifacts[1].size_in_bytes=0, f=>f.artifacts[0].name='qcs-check-other'
    ]) {
      const original = history(label,'main',p,at(main));
      breakReceipt(original);
      assert.equal((await decide(scheduled(r,recovery),at(recovery),original.get)).skip,false);
    }
    const retry = history(label,'main',p,at(main));
    retry.run.run_attempt=2;
    retry.artifacts[0].name=retry.artifacts[0].name.replace(/-1$/,'-2');
    assert.equal((await decide(scheduled(r,recovery),at(recovery),retry.get)).skip,false);
    retry.artifacts[1].name='qcs-public-sources-attempt-2';
    assert.equal((await decide(scheduled(r,recovery),at(recovery),retry.get)).skip,true);
    const outage = await decide(scheduled(r,recovery),at(recovery),async()=>{throw Error('timeout')});
    assert.ok(!outage.skip && outage.historyUnavailable);
    const verifyOnly = history(label,'guard',g,at(guard),'verified');
    assert.equal((await decide(scheduled(r,recovery),at(recovery),verifyOnly.get)).skip,false);
  });
  test(label + ' IST incomplete collection or failed upload never yields a successful receipt', () => {
    const plan = scheduled(p,main);
    for (const delta of [{blocked:['vendor']},{dropped:1},{watchDelayed:true},{releaseAuthority:true},
      {checkedAt:iso(at(main)-1)},{sources:[]}]) {
      assert.equal(finish(plan,'success',{...report(main),...delta},'1002',digest).result,'incomplete');
    }
    assert.equal(finish(plan,'failure',report(main),'1002',digest).result,'incomplete');
    assert.equal(finish(plan,'success',report(main),'','').result,'incomplete');
    assert.throws(()=>windowFor('schedule',p,at(main)-1));
    assert.throws(()=>windowFor('schedule',p,at(main)+4*3600000));
  });
}

test('manual and push activity cannot satisfy scheduled windows',async()=>{
  for (const event of ['workflow_dispatch','push']) {
    const plan = await decide(windowFor(event,'',at('09:02')),at('09:02'),null);
    assert.equal(plan.scheduled,false);
    assert.equal(plan.skip,false);
    assert.equal(plan.slot,today+'-adhoc');
  }
  assert.throws(()=>windowFor('schedule','',at('17:00')));
  const evening = windowFor('schedule','45 12 * * *',at('18:15'));
  const morning = history('0900','main','30 3 * * *',at('09:00'));
  assert.equal((await decide(evening,at('18:15'),morning.get)).skip,false);
});
