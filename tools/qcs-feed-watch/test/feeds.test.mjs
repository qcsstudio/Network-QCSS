import test from 'node:test';
import assert from 'node:assert/strict';
import { SOURCES, scanSource } from '../src/feeds.mjs';

const now = '2026-12-16T03:30:00.000Z';
const today = '2026-12-16T03:00:00.000Z';
const yesterday = '2026-12-15T03:00:00.000Z';
const old = '2026-10-01T00:00:00.000Z';
const cve = 'CVE-2026-12345';
const scan = (source, body, prior = {}, options = {}) => scanSource(source, prior, {
  now, fetchImpl: async () => new Response(body, { headers: { etag: '"abc"' } }), ...options,
});
const item = (id, description = cve, date = today, link = '/security/' + id) =>
  '<item><guid>' + id + '</guid><title>Advisory ' + id + '</title><link>' + link + '</link>' +
  '<pubDate>' + date + '</pubDate><description>' + description + '</description></item>';
const rss = (...rows) => '<rss version="2.0"><channel>' + rows.join('') + '</channel></rss>';
const xml = rss(item('a'));
const kev = (cveID = cve, extra = {}) => ({
  cveID, vendorProject: 'Cisco', product: 'Firewall', vulnerabilityName: 'Vendor bulletin',
  dateAdded: '2026-12-15', requiredAction: 'See vendor guidance', ...extra,
});
const log = (entries = [{ cveId: cve, dateUpdated: today }], fetchTime = today) =>
  ({ fetchTime, new: entries, updated: [] });
const stream = (body, bytes) => {
  const encoded = new TextEncoder().encode(body);
  let start = 0;
  return new ReadableStream({
    pull(controller) {
      if (start >= encoded.length) return controller.close();
      controller.enqueue(encoded.slice(start, start + bytes));
      start += bytes;
    },
  });
};

test('all 16 machine adapters and the Check Point review flag are explicit', async () => {
  assert.equal(new Set(SOURCES.map(s => s.id)).size, 17);
  assert.equal(SOURCES.filter(s => s.format === 'xml').length, 13);
  assert.ok(SOURCES.every(s => s.hosts.includes(new URL(s.url).hostname) && Object.isFrozen(s.hosts)));
  let calls = 0;
  const result = await scan('checkpoint', '', {}, { fetchImpl: () => { calls++; } });
  assert.equal(result.status, 'needs-browser-review');
  assert.equal(calls, 0);
  await assert.rejects(scan('unknown', ''), /Unknown source/);
  const forged = { id: 'cisco', url: 'https://untrusted.example/', hosts: ['untrusted.example'] };
  const checked = await scan(forged, '', {}, { fetchImpl: async (url, opts) => {
    assert.equal(new URL(url).hostname, 'sec.cloudapps.cisco.com');
    assert.equal(opts.redirect, 'manual');
    return new Response(xml);
  } });
  assert.equal(checked.status, 'healthy');
});

test('RSS attributes, safe plain-text excerpts, stable SHA-256 keys and tracking-free links', async () => {
  const raw = rss(item('a', '&lt;p&gt;CVE-2026-12345 and cve-2026-12345&lt;/p&gt;', today, '/a?id=42&amp;utm_medium=x#detail'));
  const a = await scan('cisco', raw), b = await scan('cisco', raw);
  assert.equal(a.status, 'healthy');
  assert.deepEqual(a.candidates, b.candidates);
  const row = a.candidates[0];
  assert.equal(row.url, 'https://sec.cloudapps.cisco.com/a?id=42');
  assert.equal(row.summary, 'CVE-2026-12345 and cve-2026-12345');
  assert.deepEqual(row.cves, [cve]);
  assert.equal(row.status, 'needs_source_review');
  for (const key of ['key', 'contentHash', 'candidateId']) assert.match(row[key], /^[\da-f]{64}$/);
  const changed = await scan('cisco', rss(item('a', 'new requirement')), a.state);
  assert.equal(changed.candidates[0].key, row.key);
  assert.notEqual(changed.candidates[0].candidateId, row.candidateId);
  assert.equal(changed.candidates[0].reason, 'source-changed');
});

test('Atom alternate anchors and RDF entries keep their source identity', async () => {
  const atom = '<feed><entry><id>tag:id</id><title>Google Cloud update</title>' +
    '<link rel="self" href="https://untrusted.example/"/><link rel="alternate" href="https://docs.cloud.google.com/support/bulletins/index#gcp-id"/>' +
    '<updated>' + today + '</updated></entry></feed>';
  const google = await scan('google-cloud', atom);
  assert.match(google.candidates[0].url, /#gcp-id$/);
  const rdf = '<rdf:RDF><item><title>Debian</title><link>https://lists.debian.org/security/1</link>' +
    '<dc:date>' + yesterday + '</dc:date></item></rdf:RDF>';
  assert.equal((await scan('debian', rdf)).candidates[0].updatedAt, yesterday);
});

test('no history flood, unknown dates stay reviewable and backdated new identities are retained', async () => {
  const a = await scan('cisco', rss(item('old', 'Old', old), item('unknown', 'Undated', '')));
  assert.equal(a.candidates.length, 1);
  assert.equal(a.candidates[0].reason, 'initial-unknown-date');
  const b = await scan('cisco', rss(item('old', 'Old', old), item('new', 'Backdated', old)), a.state);
  assert.deepEqual(b.candidates.map(c => c.externalId), ['new']);
  assert.equal(b.candidates[0].reason, 'new-identity');
});

test('a significant update is prioritized even if the published date is old and the text change is beyond the excerpt', async () => {
  const initial = rss(item('A', 'a'.repeat(2600), old));
  const previous = await scan('fortinet', initial);
  const update = rss(item('A', 'a'.repeat(2600) + 'recovery', old), item('B', 'Minor', today));
  const r = await scan('fortinet', update, previous.state, { limit: 1 });
  assert.equal(r.candidates[0].externalId, 'A');
  assert.equal(r.candidates[0].status, 'needs_revision_review');
  assert.equal(r.candidates[0].summary.length, 1800);
  assert.equal(r.deferred, 1);
  assert.equal(r.truncated, true);
});

test('a truncated batch drains even on conditional 304s, with no duplicate delivery', async () => {
  const body = rss(item('A'), item('B', 'Known exploited'), item('C'));
  const a = await scan('cisco', body, {}, { limit: 1 });
  assert.equal(a.candidates[0].externalId, 'B');
  const prior = JSON.stringify(a.state);
  const consume = state => scan('cisco', '', state, { limit: 1, fetchImpl: async (_, init) => {
    assert.equal(init.headers['If-None-Match'], '"abc"');
    return new Response(null, { status: 304 });
  } });
  const b = await consume(a.state), c = await consume(b.state), d = await consume(c.state);
  assert.equal(JSON.stringify(a.state), prior);
  assert.equal(b.status, 'not-modified');
  assert.equal(b.deferred, 1);
  assert.equal(c.deferred, 0);
  assert.equal(new Set([a, b, c].flatMap(r => r.candidates.map(v => v.externalId))).size, 3);
  assert.equal(d.candidates.length, 0);
  assert.equal((await scan('cisco', body, d.state)).candidates.length, 0);
});

test('a changed pending advisory replaces its stale version', async () => {
  const a = await scan('cisco', rss(item('A'), item('B', 'Known exploited')), {}, { limit: 1 });
  const b = await scan('cisco', rss(item('A', 'revised guidance'), item('B', 'Known exploited')), a.state);
  assert.deepEqual(b.candidates.map(c => c.summary), ['revised guidance']);
});

test('an item temporarily omitted and restored does not restart review, including changes to tracking tags', async () => {
  const bulletin = utm => '<item><title>New product security bulletin</title><link>/id/?utm_source=' + utm + '</link></item>';
  const first = await scan('cisco', rss(item('A'), bulletin('AB')));
  const reduced = await scan('cisco', rss(item('A')), first.state);
  const restored = await scan('cisco', rss(item('A'), bulletin('CD')), reduced.state);
  assert.equal(first.candidates.length, 2);
  assert.equal(restored.candidates.length, 0);
});

test('backlog overflow forces refetch and preserves important advisories until queued', async () => {
  const burst = rss(...Array.from({ length: 210 }, (_, i) => item(String(i), 'important '.repeat(185))));
  const initial = await scan('fortinet', burst, {}, { limit: 1 });
  assert.equal(initial.status, 'coverage-gap');
  assert.ok(initial.overflow > 0);
  assert.equal(initial.state.etag, null);
  const next = await scan('fortinet', burst, initial.state, { limit: 256 });
  assert.equal(next.overflow, 0);
  assert.equal(new Set([...initial.candidates, ...next.candidates].map(c => c.candidateId)).size, 210);
  assert.ok(new TextEncoder().encode(JSON.stringify(initial.state)).length < 1000000);
});

test('duplicate IDs are resolved by latest supplier date independent of item order', async () => {
  const a = item('A', 'first', yesterday), b = item('A', 'later', today);
  const normal = await scan('cisco', rss(a, b)), reversed = await scan('cisco', rss(b, a));
  assert.deepEqual(normal.candidates, reversed.candidates);
  assert.equal(normal.candidates.length, 1);
  assert.equal(normal.candidates[0].summary, 'later');
});

test('an unresolved gap survives a healthy overlapping window and 304 response', async () => {
  const a = await scan('redhat', xml, { lastSuccessAt: old, seen: {} });
  const b = await scan('redhat', rss(item('b', '', old)), a.state);
  const c = await scan('redhat', null, b.state, { fetchImpl: () => new Response(null, { status: 304 }) });
  for (const result of [a, b, c]) assert.equal(result.status, 'coverage-gap');
});

test('invalid sources do not advance state or discard pending records', async () => {
  const a = await scan('cisco', rss(item('A'), item('B')), {}, { limit: 1 });
  for (const body of ['', '<html>bad</html>', '<rss>', '<!DOCTYPE rss [<!ENTITY extract SYSTEM "file:///irrelevant">]>' + xml, rss()]) {
    const b = await scan('cisco', body, a.state);
    assert.equal(b.status, 'blocked');
    assert.equal(b.state, a.state);
    assert.equal(b.candidates.length, 0);
  }
  for (const status of [304, 429, 503]) {
    assert.equal((await scan('cisco', '', {}, { fetchImpl: () => new Response(null, { status }) })).status, 'blocked');
  }
});

test('hostile item URLs and redirects never leave the official HTTPS allowlist', async () => {
  for (const url of ['http://sec.cloudapps.cisco.com', '//127.0.0.1/a', 'https://www.cisco.com:123/', 'https://u:p@www.cisco.com/', 'https://www.cisco.com.example/']) {
    let calls = 0;
    const result = await scan('cisco', '', {}, { fetchImpl: () => {
      calls++;
      return new Response(null, { status: 302, headers: { location: url } });
    } });
    assert.equal(result.status, 'blocked');
    assert.equal(calls, 1);
    assert.equal((await scan('cisco', rss(item('bad', 'unsafe', today, url)))).status, 'blocked');
  }
});

test('redirects are bounded, validator headers are scoped to the original resource', async () => {
  let calls = 0;
  const prior = (await scan('cisco', xml)).state;
  const result = await scan('cisco', '', prior, { fetchImpl: (_, opts) => {
    if (calls++) assert.equal(opts.headers['If-None-Match'], undefined);
    return new Response(null, { status: 302, headers: { location: '/redirect' } });
  } });
  assert.equal(result.status, 'blocked');
  assert.equal(calls, 4);
});

test('both declared and streamed response sizes are bounded', async () => {
  const huge = await scan('cisco', '', {}, { fetchImpl: () => new Response(xml, { headers: { 'content-length': '5000000' } }) });
  assert.equal(huge.status, 'blocked');
  assert.equal((await scan('cisco', 'x'.repeat(3 * 1024 * 1024 + 1))).status, 'blocked');
});

test('CISA KEV watch is recent, network-relevant, canonical and survives revalidation', async () => {
  const doc = JSON.stringify({ count: 3, dateReleased: today, vulnerabilities: [
    kev(), kev('CVE-2026-12346', { vendorProject: 'Other', product: 'Desktop' }),
    kev('CVE-2026-12347', { dateAdded: '2025-01-02' }),
  ] });
  const a = await scan('cisa-kev', doc);
  assert.equal(a.watch.length, 1);
  assert.equal(a.watch[0].href, 'https://nvd.nist.gov/vuln/detail/' + cve);
  assert.equal(a.candidates[0].externalId, cve);
  assert.equal(a.candidates[0].fixedVersions, undefined);
  const b = await scan('cisa-kev', '', a.state, { fetchImpl: () => new Response(null, { status: 304 }) });
  assert.deepEqual(b.watch, a.watch);
  const stale = await scan('cisa-kev', '', a.state, {
    now: '2027-01-30T00:00:00.000Z', fetchImpl: () => new Response(null, { status: 304 }),
  });
  assert.deepEqual(stale.watch, []);
  assert.equal((await scan('cisa-kev', doc.replace(today, old), a.state)).status, 'blocked');
  assert.equal((await scan('cisa-kev', doc.replace('"count":3', '"count":2'))).status, 'blocked');
});

test('MSRC month links remain discovery metadata only', async () => {
  const result = await scan('microsoft', JSON.stringify({ value: [{
    ID: '2026-Dec', CvrfUrl: 'https://api.msrc.microsoft.com/cvrf/v3.0/cvrf/2026-Dec',
    InitialReleaseDate: yesterday, CurrentReleaseDate: today, DocumentTitle: 'December 2026 updates',
  }] }));
  assert.match(result.candidates[0].summary, /CVRF/);
  assert.equal(result.candidates[0].updatedAt, today);
});

test('CVE stream handles chunk boundaries, UTF-8 quotes, objects and repeated batches', async () => {
  const logs = [log(), log([{ cveID: cve, dateUpdated: yesterday, note: 'héllo }] "{' }], yesterday)];
  for (const payload of [logs, { deltaLog: logs }]) {
    for (const length of [1, 7, 56, 512]) {
      const result = await scan('cve-program', stream(JSON.stringify(payload), length));
      assert.equal(result.status, 'healthy', result.error);
      assert.equal(result.candidates.length, 1);
      assert.equal(result.candidates[0].updatedAt, today);
      assert.match(result.candidates[0].summary, /metadata only/);
      assert.equal(result.candidates[0].url, 'https://www.cve.org/CVERecord?id=' + cve);
    }
  }
});

test('CVE metadata bursts are bounded, counted, and watched entries take precedence', async () => {
  const entries = Array.from({ length: 500 }, (_, i) => ({ cveId: 'CVE-2026-' + (10000 + i) }));
  const priorityCves = ['CVE-2026-10499', 'CVE-2026-10498'];
  const body = JSON.stringify([log(entries)]);
  const a = await scan('cve-program', body, {}, { limit: 1, priorityCves });
  assert.equal(a.candidates[0].externalId, priorityCves[1]);
  assert.equal(a.deferred, 1);
  assert.equal(a.metadataSkipped, 498);
  assert.ok(JSON.stringify(a.state).length < 1000000);
  const b = await scan('cve-program', body, a.state, { limit: 1, priorityCves });
  assert.equal(b.candidates[0].externalId, priorityCves[0]);
});

test('bad CVE schemas, malformed tails and truncated JSON abort rather than committing a partial source', async () => {
  for (const raw of ['[]', '{}', '[{}]', '[' + JSON.stringify(log()) + ',]', '[{},', JSON.stringify([log()]) + '}', JSON.stringify([log([{ cveID: 'bogus' }])])]) {
    const result = await scan('cve-program', raw);
    assert.equal(result.status, 'blocked');
    assert.deepEqual(result.state, {});
    assert.equal(result.candidates.length, 0);
  }
});

