import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect, run } from '../bin/scan.mjs';
import { SOURCES, scanSource } from '../src/feeds.mjs';

const at = Date.parse('2026-12-16T03:30:00.000Z');
const day = 86400000;
const iso = time => new Date(time).toISOString();
const source = id => SOURCES.find(s => s.id === id);
const cisco = source('cisco');
const delta = source('cve-program');
const kev = source('cisa-kev');
const notice = (id = 'A', body = 'CVE-2026-12345', published = at - day) =>
  '<item><guid>' + id + '</guid><title>Bulletin ' + id + '</title><description>' + body + '</description>' +
  '<link>https://www.cisco.com/advisory/' + id + '</link><pubDate>' + iso(published) + '</pubDate></item>';
const rss = (...entries) => '<rss><channel>' + entries.join('') + '</channel></rss>';

function offline(response) {
  return (s, prior, opts) => scanSource(s, prior, {
    ...opts, fetchImpl: async (url, init) => response(s, url, init),
  });
}
const success = text => new Response(text, { headers: { etag: '"v1"' } });
const baseline = { sources: [cisco], now: at, scan: offline(() => success(rss(notice()))) };
const unchanged = offline(() => new Response(null, { status: 304 }));
const fail = offline(() => new Response('Service unavailable', { status: 503 }));

// Each filesystem test gets its own directory under test/. Suppress real
// GitHub runner outputs while exercising the command's persistence code.
async function fixture(t) {
  const base = await realpath(dirname(fileURLToPath(import.meta.url)));
  const root = await mkdtemp(join(base, '.scan-test-'));
  const priorExit = process.exitCode;
  const outputs = ['GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY'];
  const oldEnv = outputs.map(key => process.env[key]);
  for (const key of outputs) process.env[key] = join(root, key);
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'warn', () => {});
  t.mock.method(Date, 'now', () => at + day);
  t.after(async () => {
    process.exitCode = priorExit;
    outputs.forEach((key, index) => {
      if (oldEnv[index] === undefined) delete process.env[key];
      else process.env[key] = oldEnv[index];
    });
    const real = await realpath(root);
    assert.equal(dirname(real), base);
    assert.match(basename(real), /^\.scan-test-[a-zA-Z0-9]+$/);
    await rm(real, { recursive: true, force: true });
  });
  const state = join(root, 'state', 'discovery.json');
  return {
    root, state,
    readState: async () => JSON.parse(await readFile(state, 'utf8')),
    readReport: async () => JSON.parse(await readFile(join(root, 'artifacts', 'public-sources.json'), 'utf8')),
  };
}

test('first discovery records a baseline, no publication authority and no historical flood', async () => {
  const scan = offline(() => success(rss(notice(), notice('history', 'old', at - 6 * day))));
  const { state, report, status } = await collect(null, { ...baseline, scan });
  assert.equal(status.baseline, true);
  assert.equal(status.previousCheck, null);
  assert.equal(report.releaseAuthority, false);
  assert.equal(report.changed, 1);
  assert.equal(report.sources[0].items, 2);
  assert.deepEqual(report.records.map(r => r.externalId), ['A']);
  assert.equal(Object.keys(state.sources.cisco.seen).length, 2);
  assert.deepEqual(report.records[0].cves, ['CVE-2026-12345']);
  assert.equal(report.records[0].summary, undefined);
  assert.equal(report.sources[0].seen, undefined);
  assert.equal(report.sources[0].etag, undefined);
});

test('initial vendor coverage gaps and the browser-only source remain explicit', async () => {
  const sources = ['google-cloud', 'redhat', 'ubuntu', 'checkpoint'].map(source);
  const scan = offline(() => success(rss(notice().replace('https://www.cisco.com', ''))));
  const first = await collect(null, { sources, scan, now: at });
  assert.deepEqual(first.status.gaps, sources.map(s => s.id));
  assert.deepEqual(first.status.blocked, []);
  const second = await collect(first.state, { sources, now: at + day / 2, scan: unchanged });
  assert.deepEqual(second.status.gaps, first.status.gaps);
  assert.equal(second.status.sources[3].status, 'needs-browser-review');
  assert.equal(second.status.changed, 0);
});

test('recent and expired candidates are separated even across an eight-day outage', async () => {
  const first = await collect(null, baseline);
  const second = await collect(first.state, {
    ...baseline, now: at + 8 * day,
    scan: offline(() => success(rss(notice('B', 'new', at + 7 * day)))),
  });
  assert.equal(second.status.previousCheck, iso(at));
  assert.equal(second.status.baseline, false);
  assert.deepEqual(second.status.gaps, ['cisco']);
  assert.deepEqual(second.report.records.map(r => r.externalId), ['B']);
});

test('ISO and epoch clocks apply the same age window and reject future state', async () => {
  const first = await collect(null, baseline);
  const numeric = await collect(first.state, { ...baseline, now: at + day / 2, scan: unchanged });
  const string = await collect(first.state, { ...baseline, now: iso(at + day / 2), scan: unchanged });
  assert.deepEqual(string.report, numeric.report);
  await assert.rejects(collect(first.state, { ...baseline, now: iso(at - day) }));
  await assert.rejects(collect(first.state, { ...baseline, now: at - day }));
});

test('a blocked source retains its validators, previous successful check, queued items and metadata index', async () => {
  const burst = rss(...Array.from({ length: 40 }, (_, i) => notice('record-' + i)));
  const first = await collect(null, { ...baseline, scan: offline(() => success(burst)) });
  assert.equal(first.status.sources[0].deferred, 8);
  const copy = JSON.stringify(first.state);
  const failed = await collect(first.state, { ...baseline, now: at + 1000, scan: fail });
  assert.deepEqual(failed.status.blocked, ['cisco']);
  assert.equal(failed.status.sources[0].lastSuccessAt, iso(at));
  assert.equal(failed.status.sources[0].changes, 0);
  assert.deepEqual(failed.state.sources.cisco, first.state.sources.cisco);
  assert.deepEqual(failed.report.records, first.report.records);
  assert.equal(JSON.stringify(first.state), copy);
  const retry = await collect(failed.state, { ...baseline, now: at + 2000, scan: unchanged });
  assert.equal(retry.status.changed, 8);
  assert.equal(retry.report.records.length, 40);
  assert.equal(new Set(retry.report.records.map(r => r.candidateId)).size, 40);
});

test('CISA outage preserves the previous watch contents and exposes the actual last success', async () => {
  const doc = JSON.stringify({ vulnerabilities: [{
    cveID: 'CVE-2026-12345', product: 'Firewall', vendorProject: 'Cisco',
    vulnerabilityName: 'Vendor notice', dateAdded: '2026-12-15',
  }] });
  const first = await collect(null, { sources: [kev], now: at, scan: offline(() => success(doc)) });
  const second = await collect(first.state, { sources: [kev], now: at + 2 * day, scan: fail });
  assert.equal(first.report.watch.length, 1);
  assert.equal(first.report.watchDelayed, false);
  assert.equal(second.report.watchDelayed, true);
  assert.equal(second.report.watchCheckedAt, iso(at));
  assert.deepEqual(second.report.watch, first.report.watch);
  assert.equal(second.report.sources[0].lastSuccessAt, iso(at));
  assert.equal(second.report.sources[0].status, 'blocked');
  assert.deepEqual(second.report.blocked, ['cisa-kev']);
});

test('only supplier or KEV matches promote a metadata-only CVE, including on the next scan', async () => {
  const watched = [];
  const feeds = offline(s => {
    if (s.id === 'cisco') return success(rss(notice()));
    return success(JSON.stringify([{ fetchTime: iso(at - 1000), new: [
      { cveId: 'CVE-2026-12345' }, { cveId: 'CVE-2026-23456' },
    ], updated: [] }]));
  });
  const scan = (s, prior, opts) => {
    if (s.id === delta.id) watched.push(opts.priorityCves);
    return feeds(s, prior, opts);
  };
  const a = await collect(null, { sources: [delta, cisco], scan, now: at });
  const b = await collect(a.state, { sources: [delta, cisco], scan, now: at + 1000 });
  assert.deepEqual(watched, [['CVE-2026-12345'], ['CVE-2026-12345']]);
  assert.equal(a.report.records.length, 3);
  assert.equal(b.report.changed, 0);
  assert.deepEqual(b.report.records, a.report.records);
});

test('metadata-only sampling is visible in the report', async () => {
  const doc = JSON.stringify([{ fetchTime: iso(at - 1000), updated: [],
    new: Array.from({ length: 90 }, (_, i) => ({ cveId: 'CVE-2026-' + (1000 + i) })),
  }]);
  const { status } = await collect(null, { sources: [delta], now: at, scan: offline(() => success(doc)) });
  assert.equal(status.sources[0].metadataSkipped + status.changed, 90);
  assert.equal(status.sources[0].metadataSkipped, 58);
});

test('duplicate candidate IDs count once, source revisions remain separate, and conflicting source results fail', async () => {
  const actual = await baseline.scan(cisco, {}, { now: at });
  const replay = async () => ({ ...actual, candidates: [...actual.candidates, ...actual.candidates] });
  const first = await collect(null, { ...baseline, scan: replay });
  assert.equal(first.report.records.length, 1);
  assert.equal(first.status.changed, 1);
  const second = await collect(first.state, { ...baseline, scan: replay });
  assert.equal(second.status.changed, 0);
  const third = await collect(second.state, { ...baseline, now: at + day / 2,
    scan: offline(() => success(rss(notice('A', 'Updated vendor guidance')))),
  });
  assert.equal(third.report.records.length, 2);
  assert.equal(third.report.records[0].reason, 'source-changed');
  await assert.rejects(collect(first.state, { ...baseline, scan: async () => ({ ...actual, sourceId: 'other' }) }), /Mismatched/);
});

test('persisted state and discovery report resume cleanly on repeated runs', async t => {
  const f = await fixture(t);
  const a = await run(f.root, baseline);
  assert.deepEqual(await f.readReport(), a);
  const initial = await f.readState();
  assert.equal(initial.sources.cisco.etag, '"v1"');
  const b = await run(f.root, { ...baseline, scan: unchanged, now: at + day / 2 });
  assert.equal(b.changed, 0);
  assert.deepEqual(b.records, a.records);
  assert.deepEqual(await f.readReport(), b);
  assert.equal((await f.readState()).sources.cisco.lastSuccessAt, iso(at + day / 2));
  await assert.rejects(stat(f.state + '.tmp'), { code: 'ENOENT' });
  await assert.rejects(stat(join(f.root, '.discovery.lock')), { code: 'ENOENT' });
});

test('a recent healthy run suppresses a redundant recovery while a stale run permits one', async t => {
  const f = await fixture(t);
  await run(f.root, { ...baseline, now: Date.now() - 5 * 3600000 });
  const recovered = await run(f.root, { ...baseline, now: Date.now() - 1000, recovery: true });
  assert.equal(recovered.baseline, false);
  const skipped = await run(f.root, { ...baseline, now: Date.now(), recovery: true,
    scan: async () => { throw Error('unexpected repeated scan'); },
  });
  assert.equal(skipped, undefined);
  assert.match(await readFile(join(f.root, 'GITHUB_OUTPUT'), 'utf8'), /skip=true/);
});

test('the 3,000-row cap discloses excluded records and keeps priority ordering', async () => {
  const { state } = await collect(null, baseline);
  const template = state.records[0];
  state.records = Array.from({ length: 3001 }, (_, i) => ({
    ...template, candidateId: i.toString(16).padStart(64, '0'), priority: i === 0 ? 1 : 20,
  }));
  const result = await collect(state, { ...baseline, scan: unchanged });
  assert.equal(result.report.dropped, 1);
  assert.equal(result.report.records.length, 3000);
  assert.ok(result.report.records.every(r => r.priority === 20));
});

test('overlapping scans are rejected and another run’s lock survives', async t => {
  const f = await fixture(t);
  const file = join(f.root, '.discovery.lock');
  await writeFile(file, 'other owner');
  await assert.rejects(run(f.root, baseline), { code: 'EEXIST' });
  assert.equal(await readFile(file, 'utf8'), 'other owner');
});

test('corrupt or partially missing persisted state cannot be mistaken for a first run', async t => {
  const f = await fixture(t);
  await mkdir(dirname(f.state));
  for (const raw of ['{', 'null', '{"version":0}', JSON.stringify({
    version: 1, blocked: [], checkedAt: iso(Date.now() - 1000),
  })]) {
    await writeFile(f.state, raw);
    await assert.rejects(run(f.root, { ...baseline, recovery: true, now: Date.now() }));
    assert.equal(await readFile(f.state, 'utf8'), raw);
    await assert.rejects(stat(join(f.root, '.discovery.lock')), { code: 'ENOENT' });
  }
});

test('unexpected adapter failure leaves the prior snapshot unchanged', async t => {
  const f = await fixture(t);
  await run(f.root, baseline);
  const prior = await readFile(f.state, 'utf8');
  await assert.rejects(run(f.root, { ...baseline, scan: async () => { throw Error('test failure'); } }), /test failure/);
  assert.equal(await readFile(f.state, 'utf8'), prior);
  await assert.rejects(stat(join(f.root, '.discovery.lock')), { code: 'ENOENT' });
});

