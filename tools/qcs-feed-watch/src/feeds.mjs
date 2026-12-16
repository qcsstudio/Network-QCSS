// Discovery only. No API credentials, state mutation, publication or HTML rendering here.
// The caller must save the returned candidate batch and state in the SAME transaction.
import { XMLParser, XMLValidator } from 'fast-xml-parser';

export const SOURCES = Object.freeze([
  ['cisco', 'Cisco', 'xml',
    'https://sec.cloudapps.cisco.com/security/center/psirtrss20/CiscoSecurityAdvisory.xml',
    ['sec.cloudapps.cisco.com', 'www.cisco.com']],
  ['fortinet', 'Fortinet', 'xml',
    'https://filestore.fortinet.com/fortiguard/rss/ir.xml',
    ['filestore.fortinet.com', 'fortiguard.fortinet.com', 'www.fortiguard.com', 'www.fortinet.com']],
  ['palo-alto', 'Palo Alto Networks', 'xml',
    'https://security.paloaltonetworks.com/rss.xml',
    ['security.paloaltonetworks.com']],
  ['sonicwall', 'SonicWall', 'xml',
    'https://psirtapi.global.sonicwall.com/api/v1/feed/rss.xml',
    ['psirtapi.global.sonicwall.com', 'psirt.global.sonicwall.com']],
  ['arista', 'Arista', 'xml',
    'https://www.arista.com/en/support/advisories-notices/security-advisory-rss',
    ['www.arista.com', 'arista.com']],
  ['checkpoint', 'Check Point', 'browser-index',
    'https://support.checkpoint.com/security-advisories',
    ['support.checkpoint.com']],
  ['aws', 'Amazon Web Services', 'xml',
    'https://aws.amazon.com/security/security-bulletins/rss/feed/',
    ['aws.amazon.com']],
  ['google-cloud', 'Google Cloud', 'xml',
    'https://cloud.google.com/feeds/google-cloud-security-bulletins.xml',
    ['cloud.google.com', 'docs.cloud.google.com']],
  ['microsoft', 'Microsoft', 'msrc',
    'https://api.msrc.microsoft.com/cvrf/v3.0/updates',
    ['api.msrc.microsoft.com', 'msrc.microsoft.com']],
  ['juniper-mist', 'Juniper Mist', 'xml',
    'https://www.mist.com/documentation/category/security-alerts/feed/',
    ['www.mist.com', 'www.juniper.net', 'supportportal.juniper.net']],
  ['ubuntu', 'Ubuntu', 'xml',
    'https://ubuntu.com/security/notices/rss.xml',
    ['ubuntu.com']],
  ['redhat', 'Red Hat', 'xml',
    'https://security.access.redhat.com/data/metrics/rhsa.rss',
    ['security.access.redhat.com', 'access.redhat.com', 'www.redhat.com']],
  ['debian', 'Debian', 'xml',
    'https://www.debian.org/security/dsa',
    ['www.debian.org', 'security-tracker.debian.org', 'lists.debian.org']],
  ['splunk', 'Splunk', 'xml',
    'https://advisory.splunk.com/feed.xml',
    ['advisory.splunk.com']],
  ['nodejs', 'Node.js', 'xml',
    'https://nodejs.org/en/feed/vulnerability.xml',
    ['nodejs.org']],
  ['cisa-kev', 'Cross-vendor / CISA', 'kev',
    'https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json',
    ['www.cisa.gov']],
  ['cve-program', 'Cross-vendor / CVE Program', 'cve-delta',
    'https://raw.githubusercontent.com/CVEProject/cvelistV5/main/cves/deltaLog.json',
    ['raw.githubusercontent.com', 'github.com', 'www.cve.org']],
].map(([id, vendor, format, url, hosts]) => Object.freeze({ id, vendor, format, url, hosts: Object.freeze(hosts) })));

const index = new Map(SOURCES.map(s => [s.id, s]));
const DAY = 86400000;
const MiB = 1024 * 1024;
const MAX = { xml: 3 * MiB, kev: 5 * MiB, msrc: MiB, 'cve-delta': 64 * MiB };
const CVE = /^CVE-\d{4}-\d{4,19}$/;
const encoder = new TextEncoder();
const xml = new XMLParser({
  ignoreAttributes: false, attributeNamePrefix: '@', parseTagValue: false, processEntities: false,
});
const many = v => v == null ? [] : Array.isArray(v) ? v : [v];
const plain = v => typeof v === 'string' ? v : typeof v?.['#text'] === 'string' ? v['#text'] : '';
const iso = v => Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const compare = (a, b) => a === b ? 0 : (a < b ? -1 : 1);
const requireThat = (ok, message) => { if (!ok) throw new FeedError(message); };
class FeedError extends Error {}
async function hash(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

function definition(source) {
  const selected = index.get(typeof source === 'string' ? source : source?.id);
  requireThat(selected, 'Unknown source');
  return selected; // Never allow caller-provided hosts, formats or target URLs.
}

function trustedUrl(source, value, base = source.url) {
  requireThat(typeof value === 'string' && value.trim() && value.length <= 2048 &&
    !/[\u0000-\u001f\u007f\\]/.test(value), 'Missing or unsafe feed link');
  const link = new URL(value, base);
  requireThat(link.protocol === 'https:' && !link.username && !link.password && !link.port &&
    source.hosts.includes(link.hostname), 'Unapproved link or redirect');
  // The advisory-specific anchor is significant for Google's single-page bulletins.
  if (source.id !== 'google-cloud') link.hash = '';
  for (const k of [...link.searchParams.keys()]) if (/^utm_/i.test(k)) link.searchParams.delete(k);
  requireThat(link.href.length <= 2048, 'Feed link too long');
  return link.href;
}

async function request(source, prior, fetchImpl) {
  let url = trustedUrl(source, source.url);
  const signal = AbortSignal.timeout(25000);
  for (let i = 0; i <= 3; i++) {
    const headers = {
      Accept: source.format === 'xml' ? 'application/rss+xml,application/atom+xml,application/xml,text/xml' : 'application/json',
      'User-Agent': 'QCS-Advisory-Watch/2.0 (+https://www.qcsstudio.com/)',
    };
    const conditional = prior.lastSuccessAt && (prior.validatorUrl ?? source.url) === url &&
      (prior.etag || prior.lastModified);
    if (conditional && prior.etag) headers['If-None-Match'] = prior.etag;
    if (conditional && prior.lastModified) headers['If-Modified-Since'] = prior.lastModified;
    const res = await fetchImpl(url, { headers, signal, redirect: 'manual' });
    if (res.status === 200) return { res, url };
    await res.body?.cancel().catch(() => {});
    if (res.status === 304) {
      requireThat(conditional, 'Unsolicited 304 response');
      return { res, url };
    }
    requireThat([301, 302, 303, 307, 308].includes(res.status), 'Source HTTP ' + res.status);
    url = trustedUrl(source, res.headers.get('location'), url);
    if (source.format === 'cve-delta') {
      requireThat(url === source.url, 'CVE log redirect outside its source file');
    }
  }
  throw new FeedError('Too many redirects');
}

async function* chunks(res, maxBytes, stats) {
  if (!res.body || Number(res.headers.get('content-length')) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new FeedError('Missing or oversized source response');
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      stats.bytes += value.byteLength;
      requireThat(stats.bytes <= maxBytes, 'Source exceeds byte limit');
      yield decoder.decode(value, { stream: true });
    }
    const end = decoder.decode();
    if (end) yield end;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// The upstream CVE log can exceed 25 MB. Decode one batch at a time rather
// than constructing a second full list of tens of thousands of records.
async function* batches(stream) {
  let prefix = '', suffix = '', block = '', objectDepth = 0, quoted = false, escaped = false;
  let open = false, wrapped = false, ended = false, delim = 'start';
  for await (const chunk of stream) {
    let from = 0;
    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i];
      if (!open) {
        if (ch !== '[') {
          requireThat(prefix.length < 256, 'Unsupported CVE envelope');
          prefix += ch;
          continue;
        }
        wrapped = /^\s*\{\s*"deltaLog"\s*:\s*$/.test(prefix);
        requireThat(wrapped || !prefix.trim(), 'Unsupported CVE envelope');
        open = true;
      } else if (ended) {
        requireThat(suffix.length < 256, 'Malformed CVE suffix');
        suffix += ch;
      } else if (!objectDepth) {
        if (/\s/.test(ch)) continue;
        if (ch === ',' && delim === 'comma') delim = 'object';
        else if (ch === ']' && delim !== 'object') ended = true;
        else if (ch === '{' && delim !== 'comma') { from = i; objectDepth = 1; }
        else throw new FeedError('Malformed CVE batch list');
      } else if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') quoted = true;
      else if (ch === '{') objectDepth++;
      else if (ch === '}' && --objectDepth === 0) {
        block += chunk.slice(from, i + 1);
        requireThat(block.length <= 8 * MiB, 'Oversized CVE batch');
        yield JSON.parse(block);
        block = '';
        delim = 'comma';
      }
    }
    if (objectDepth) {
      block += chunk.slice(from);
      requireThat(block.length <= 8 * MiB, 'Oversized CVE batch');
    }
  }
  requireThat(ended && suffix.trim() === (wrapped ? '}' : ''), 'Incomplete CVE log');
}

function xmlRows(body) {
  requireThat(!/<!DOCTYPE|<!ENTITY/i.test(body), 'DTD and entities forbidden');
  requireThat(XMLValidator.validate(body) === true, 'Invalid XML feed');
  const doc = xml.parse(body);
  const entries = many(doc.rss?.channel?.item ?? doc.feed?.entry ?? doc['rdf:RDF']?.item);
  requireThat(entries.length && entries.length <= 1024, 'Missing or oversized RSS, Atom or RDF list');
  return entries.map(e => {
    const links = many(e.link);
    const link = links.find(l => l?.['@rel'] === 'alternate') ?? links[0];
    const url = (link?.['@href'] || plain(link)).replace(/&amp;/g, '&');
    return {
      id: plain(e.guid || e.id), title: plain(e.title), url,
      published: plain(e.pubDate || e.published || e['dc:date']),
      updated: plain(e.updated || e['dc:date'] || e.pubDate || e.published),
      summary: plain(e.description || e.summary || e.content || e['content:encoded']),
    };
  });
}

function microsoftRows(doc) {
  requireThat(Array.isArray(doc.value) && doc.value.length && doc.value.length <= 1024, 'Invalid MSRC index');
  return doc.value.map(e => ({
    id: e.ID, title: e.DocumentTitle || e.Alias || e.ID, url: e.CvrfUrl,
    published: e.InitialReleaseDate, updated: e.CurrentReleaseDate,
    summary: 'Monthly vendor update index. Check the referenced CVRF and primary vulnerability records before drafting.',
  }));
}

function kevRows(doc, prior, stats) {
  const rows = doc.vulnerabilities;
  requireThat(Array.isArray(rows) && rows.length > 0 && rows.length <= 4096 &&
    (doc.count == null || doc.count === rows.length), 'Invalid or incomplete KEV catalog');
  const released = iso(doc.dateReleased);
  requireThat(!prior.catalogReleasedAt || (released && released >= prior.catalogReleasedAt), 'Older KEV catalog');
  stats.catalogReleasedAt = released;
  const ids = new Set();
  return rows.map(e => {
    requireThat(CVE.test(e.cveID) && !ids.has(e.cveID) && /^\d{4}-\d{2}-\d{2}$/.test(e.dateAdded) &&
      iso(e.dateAdded)?.slice(0, 10) === e.dateAdded && plain(e.vendorProject) && plain(e.product), 'Invalid KEV entry');
    ids.add(e.cveID);
    return {
      id: e.cveID, title: e.vulnerabilityName, published: e.dateAdded, updated: e.dateAdded,
      url: 'https://www.cisa.gov/known-exploited-vulnerabilities-catalog?field_cve=' + e.cveID,
      summary: [e.vendorProject, e.product, e.shortDescription, e.requiredAction, e.dueDate, e.knownRansomwareCampaignUse, e.notes].filter(Boolean).join(' '),
      supplier: e.vendorProject, product: e.product,
    };
  });
}

async function cveRows(stream, prior, stats, priorityCves, now) {
  const cutoff = Date.parse(prior.latestBatchAt || prior.lastSuccessAt) || now - 3 * DAY;
  const newest = new Map();
  let latest = null, oldest = null, count = 0;
  for await (const log of batches(stream)) {
    requireThat(Array.isArray(log.new) && Array.isArray(log.updated), 'Unsupported CVE change-log schema');
    const batchDate = iso(log.fetchTime);
    requireThat(batchDate, 'Missing CVE batch timestamp');
    if (!latest || batchDate > latest) latest = batchDate;
    if (!oldest || batchDate < oldest) oldest = batchDate;
    const stale = Date.parse(batchDate) < cutoff;
    for (const group of [log.new, log.updated]) for (const e of group) {
      const id = e.cveId || e.cveID;
      requireThat(CVE.test(id), 'Invalid CVE identifier');
      count++;
      if (stale && !priorityCves.has(id)) continue;
      const updated = iso(e.dateUpdated) || batchDate;
      const existing = newest.get(id);
      if (existing && existing.updated >= updated) continue;
      // A CVE entry identifies data to research. Never treat a link supplied by
      // a third-party feed as a fetch target. Generate the canonical CVE.org URL.
      newest.set(id, { id, updated, published: e.datePublished });
      requireThat(newest.size <= 100000, 'Oversized CVE change set');
    }
  }
  requireThat(oldest && latest, 'Empty CVE log');
  requireThat(!prior.latestBatchAt || latest >= prior.latestBatchAt, 'Older CVE log');
  stats.items = count;
  stats.oldest = oldest;
  stats.latestBatchAt = latest;
  const ranked = [...newest.values()].sort((a, b) => Number(priorityCves.has(b.id)) - Number(priorityCves.has(a.id))
    || compare(b.updated, a.updated) || compare(a.id, b.id));
  // CVE IDs alone have no verified product, severity or applicability. Keep
  // every watched vendor match ahead of unclassified metadata in burst periods.
  const matches = ranked.filter(row => priorityCves.has(row.id)).length;
  requireThat(matches <= 2048, 'Too many priority CVEs for one scan');
  const sample = ranked.slice(0, matches + 48);
  stats.metadataSkipped = ranked.length - sample.length;
  return sample.map(row => ({
    ...row, title: row.id, url: 'https://www.cve.org/CVERecord?id=' + row.id,
    summary: 'CVE change metadata only. Verify CNA, vendor and affected products before drafting.',
  }));
}

const decode = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'", nbsp: ' ' };
function text(value, limit) {
  return plain(value).replace(/&(lt|gt|amp|quot|apos|nbsp);/gi, (_, entity) => decode[entity.toLowerCase()])
    .replace(/<[^<>]{1,1024}>/g, ' ').replace(/[<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, limit);
}

// Numbers represent triage order only. They are not CVSS scores or public claims.
const network = /\b(?:forti\w+|cisco|sonicwall|arista|check\s?point|palo alto|pan-os|juniper|junos|f5|big-ip|netscaler|citrix|aruba|ivanti|vmware|esxi|aws|azure|google cloud|gcp|kubernetes|openshift|docker|vpn|firewall|router|switch|gateway|wi-fi|hypervisor|active directory|windows server|exchange server|microsoft entra|splunk|cloud|load balanc\w+|network\w*)\b/i;
function triage(source, candidate, priorityCves, now) {
  const corpus = [candidate.title, candidate.summary, candidate.vendor].join(' ');
  if (source.format === 'cve-delta') return priorityCves.has(candidate.externalId) ? 38 : 2;
  const age = now - Date.parse(candidate.updatedAt);
  const reasons = [];
  const weight = (condition, amount, reason) => {
    if (!condition) return 0;
    reasons.push(reason);
    return amount;
  };
  const priority = 10
    + weight(source.format === 'kev', 65, 'cisa-kev')
    + weight(network.test(corpus), 20, 'service-fit')
    + weight(candidate.cves.some(id => priorityCves.has(id)), 30, 'watched-cve')
    + weight(/\b(?:known exploited|actively exploited|active exploitation|exploited in the wild|observed exploitation)\b/i.test(corpus), 45, 'check-exploitation')
    + weight(/\b(?:critical|remote code execution|authentication bypass|unauthenticated|privilege escalation)\b/i.test(corpus), 10, 'check-severity')
    + weight(candidate.reason === 'source-changed', 15, 'issuer-revision')
    + weight(/\b(?:recovery|workaround|credential rotation|newly affected|updated (?:guidance|recommendation)|revised (?:guidance|advisory)|revision history)\b/i.test(corpus), 6, 'check-updated-guidance')
    + weight(age >= 0 && age < DAY, 8, 'last-day')
    + weight(age >= DAY && age < 3 * DAY, 4, 'last-three-days');
  candidate.signals = reasons;
  return priority;
}

function normalize(row, source) {
  const url = trustedUrl(source, row.url);
  const externalId = source.format === 'xml' && (!row.id || row.id === row.url) ? url : row.id;
  requireThat(typeof externalId === 'string' && externalId.trim() && externalId.length <= 1500 &&
    !/[\u0000-\u001f\u007f]/.test(externalId), 'Missing stable item identity');
  const title = text(row.title, 360);
  requireThat(title, 'Missing advisory title');
  const publishedAt = iso(row.published);
  const updatedAt = iso(row.updated) || publishedAt;
  const summary = text(row.summary, 1800);
  const cves = [...new Set(((externalId + ' ' + row.title + ' ' + row.summary)
    .match(/\bCVE-\d{4}-\d{4,19}\b/gi) ?? []).map(v => v.toUpperCase()))].slice(0, 64);
  const item = { sourceId: source.id, vendor: source.vendor, externalId, title, url, publishedAt, updatedAt, summary, cves };
  return { row, item };
}

async function identify(record, source) {
  const { row, item } = record;
  const [key, contentHash] = await Promise.all([
    hash([source.id, item.externalId]),
    // Include the full vendor summary in the revision fingerprint, even though
    // only a bounded plain-text excerpt can enter the private review queue.
    hash({ sourceId: source.id, vendor: source.vendor, externalId: item.externalId, title: row.title,
      url: item.url, publishedAt: item.publishedAt, updatedAt: item.updatedAt, summary: row.summary }),
  ]);
  return { ...item, key, contentHash };
}

async function extract(source, res, prior, stats, priorityCves, now) {
  const stream = chunks(res, MAX[source.format], stats);
  let rows;
  if (source.format === 'cve-delta') {
    rows = await cveRows(stream, prior, stats, priorityCves, now);
  } else {
    let body = '';
    for await (const part of stream) body += part;
    if (source.format === 'xml') rows = xmlRows(body);
    else if (source.format === 'msrc') rows = microsoftRows(JSON.parse(body));
    else rows = kevRows(JSON.parse(body), prior, stats);
  }
  const unique = new Map();
  for (const row of rows) {
    const record = normalize(row, source);
    const { externalId, updatedAt } = record.item;
    const previous = unique.get(externalId);
    if (!previous || (updatedAt || '') > (previous.item.updatedAt || '') ||
        (updatedAt === previous.item.updatedAt && JSON.stringify(row) > JSON.stringify(previous.row))) {
      unique.set(externalId, record);
    }
  }
  const records = [...unique.values()];
  stats.items ??= records.length;
  stats.oldest ??= records.map(r => r.item.updatedAt).filter(Boolean).sort()[0] || null;
  if (source.format === 'kev') {
    stats.watch = records.filter(({ item, row }) => {
      const age = now - Date.parse(item.publishedAt);
      return age >= 0 && age <= 31 * DAY && network.test(row.supplier + ' ' + row.product);
    }).sort((a, b) => compare(b.item.publishedAt, a.item.publishedAt) || compare(a.item.externalId, b.item.externalId))
      .slice(0, 5).map(({ row, item }) => ({
        id: item.externalId, kind: 'known-exploited', vendor: text(row.supplier, 300), product: text(row.product, 600),
        title: item.title.slice(0, 300), date: item.publishedAt.slice(0, 10), href: 'https://nvd.nist.gov/vuln/detail/' + item.externalId,
      }));
  }
  const items = [];
  for (let i = 0; i < records.length; i += 32) {
    items.push(...await Promise.all(records.slice(i, i + 32).map(r => identify(r, source))));
  }
  return items;
}

function oldDigest(prior, key) {
  const row = prior.seen?.[key];
  return typeof row === 'string' ? row : row?.contentHash;
}

function stage(source, candidates, limit, now) {
  // Carry a bounded private backlog across runs, including 304s. Age boosts
  // stop a large sequence of new advisories starving an older important one.
  const rank = c => c.priority + Math.min(150, Math.max(0, Math.floor((now - Date.parse(c.firstSeenAt)) / DAY)) * 12);
  const ordered = [...candidates.values()].sort((a, b) => rank(b) - rank(a)
    || compare(b.updatedAt || '', a.updatedAt || '') || compare(a.key, b.key));
  const selected = ordered.slice(0, limit);
  const pending = [], overflow = [];
  let budget = 330000;
  for (const c of ordered.slice(limit)) {
    if (source.format === 'cve-delta' && c.priority === 2) continue;
    const size = encoder.encode(JSON.stringify(c)).length + 1;
    if (size > budget) overflow.push(c);
    else { budget -= size; pending.push(c); }
  }
  return { selected, pending, overflow, total: ordered.length };
}

async function reconcile(source, items, prior, stats, limit, priorityCves, now, at) {
  const seen = {};
  const queue = new Map((prior.pending || []).map(c => [c.key, c]));
  const first = !prior.lastSuccessAt;
  // Keep only the current snapshot plus the bounded review backlog. Submitted
  // candidate IDs are durable in the caller's separate deduplication ledger.
  for (const item of items) {
    seen[item.key] = item.contentHash;
    const old = oldDigest(prior, item.key);
    if (old === item.contentHash) continue;
    if (!old && first && item.updatedAt && Date.parse(item.updatedAt) < now - 3 * DAY &&
        !(source.format === 'cve-delta' && priorityCves.has(item.externalId))) continue;
    const reason = old ? 'source-changed' : first ?
      (item.updatedAt ? 'initial-recent' : 'initial-unknown-date') : 'new-identity';
    const candidate = {
      ...item, reason, candidateId: await hash([item.key, item.contentHash]),
      status: old ? 'needs_revision_review' : 'needs_source_review',
      firstSeenAt: queue.get(item.key)?.firstSeenAt ?? at,
    };
    candidate.priority = triage(source, candidate, priorityCves, now);
    queue.set(item.key, candidate);
  }
  const batch = stage(source, queue, limit, now);
  for (const item of batch.overflow) {
    const previous = oldDigest(prior, item.key);
    if (previous) seen[item.key] = previous;
    else delete seen[item.key];
  }
  // Retain a small history in case a temporarily incomplete response drops
  // and then restores an older item. Refresh present keys at the end.
  const ceiling = source.format === 'kev' ? 4096 : source.format === 'cve-delta' ? 2304 : 1024;
  const room = ceiling - Object.keys(seen).length;
  const history = room <= 0 ? [] : Object.keys(prior.seen || {})
    .filter(k => !seen[k] && /^[a-f0-9]{64}$/.test(k) && /^[a-f0-9]{64}$/.test(oldDigest(prior, k)))
    .slice(-room).map(k => [k, oldDigest(prior, k)]);
  // A gap is retained until the caller explicitly reconciles the time range.
  const gap = Boolean(prior.coverageGap || batch.overflow.length ||
    (prior.lastSuccessAt && stats.oldest && Date.parse(prior.lastSuccessAt) < Date.parse(stats.oldest)));
  return {
    seen: { ...Object.fromEntries(history), ...seen }, batch, gap,
    metadataSkipped: (stats.metadataSkipped || 0) + batch.total - batch.selected.length - batch.pending.length - batch.overflow.length,
  };
}

function report(source, state, status, stats, batch) {
  const result = {
    sourceId: source.id, status, state, items: stats.items ?? 0, bytes: stats.bytes,
    coverageGap: Boolean(state.coverageGap), oldestAvailableItem: stats.oldest ?? null,
    candidates: batch.selected, deferred: batch.pending.length, overflow: batch.overflow.length,
    metadataSkipped: stats.metadataSkipped ?? 0,
    truncated: Boolean(batch.pending.length || batch.overflow.length || stats.metadataSkipped),
  };
  if (source.format === 'kev') result.watch = state.watch ?? [];
  return result;
}

export async function scanSource(sourceOrId, prior = {}, options = {}) {
  const source = definition(sourceOrId);
  const { now = Date.now(), fetchImpl = fetch, limit = 16, priorityCves = [] } = options;
  const time = new Date(now).getTime();
  requireThat(Number.isFinite(time) && Number.isInteger(limit) && limit >= 1 && limit <= 512, 'Invalid scan options');
  const at = new Date(time).toISOString();
  const stats = { bytes: 0 };
  const unchanged = { selected: [], pending: [], overflow: [] };
  if (source.format === 'browser-index') {
    return report(source, prior, 'needs-browser-review', stats, unchanged);
  }
  try {
    requireThat(prior && (!prior.sourceId || prior.sourceId === source.id) &&
      (!prior.lastSuccessAt || (iso(prior.lastSuccessAt) && prior.seen && typeof prior.seen === 'object')) &&
      (!prior.pending || (Array.isArray(prior.pending) && prior.pending.every(item =>
        item.sourceId === source.id && /^[a-f0-9]{64}$/.test(item.key) && Number.isFinite(item.priority)))), 'Invalid scanner state');
    const { res, url } = await request(source, prior, fetchImpl);
    if (res.status === 304) {
      const batch = stage(source, new Map((prior.pending || []).map(c => [c.key, c])), limit, time);
      const state = { ...prior, lastSuccessAt: at, pending: batch.pending };
      if (source.format === 'kev') {
        state.watch = (prior.watch ?? []).filter(item => time - Date.parse(item.date) <= 31 * DAY);
      }
      return report(source, state, state.coverageGap ? 'coverage-gap' : 'not-modified', stats, batch);
    }
    const watch = new Set([...priorityCves].map(v => String(v).toUpperCase()).filter(v => CVE.test(v)));
    const items = await extract(source, res, prior, stats, watch, time);
    const { seen, batch, gap, metadataSkipped } = await reconcile(source, items, prior, stats, limit, watch, time, at);
    stats.metadataSkipped = metadataSkipped;
    const retry = Boolean(batch.overflow.length);
    const validator = key => retry ? null : (res.headers.get(key) || '').slice(0, 1024) || null;
    const state = {
      sourceId: source.id, seen, pending: batch.pending, coverageGap: gap, lastSuccessAt: at,
      etag: validator('etag'), lastModified: validator('last-modified'), validatorUrl: url,
      ...(source.format === 'kev' ? { watch: stats.watch, catalogReleasedAt: stats.catalogReleasedAt } : {}),
      ...(source.format === 'cve-delta' ? { latestBatchAt: retry ? prior.latestBatchAt : stats.latestBatchAt } : {}),
    };
    requireThat(encoder.encode(JSON.stringify(state)).length < 1000000, 'Source state exceeds storage limit');
    return report(source, state, gap ? 'coverage-gap' : 'healthy', stats, batch);
  } catch (err) {
    const error = err instanceof FeedError ? err.message :
      err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'Source timeout' : 'Source fetch or parsing failed';
    return { ...report(source, prior || {}, 'blocked', stats, unchanged), error };
  }
}

