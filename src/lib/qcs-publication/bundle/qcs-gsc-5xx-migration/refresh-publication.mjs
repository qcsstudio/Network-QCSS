import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { exportCurrentScope } from './current-scope.mjs';
import { validatePayload } from './static-release.mjs';
import { capturePublicationInventory } from '../qcs-all-public-cloudflare-20261128/current-publication-inventory.mjs';
import { normalizePublicationHeaders } from '../qcs-all-public-cloudflare-20261128/publication-worker/registry.mjs';
import { readSitemap, renderSitemap, site } from '../qcs-sitemap-repair/cloudflare/sitemap.mjs';

import inventory from './expected-urls.json' with { type: 'json' };
const sitemapPath = '/sitemap.xml';
const watchPath = '/courses/fortigate/watch/firewall-decisions';
const slug = '[a-z0-9]+(?:-[a-z0-9]+)*';
const families = [
  { name: 'articles', route: new RegExp(`^/resources/${slug}$`), cap: 300 },
  { name: 'advisories', route: new RegExp(`^/security-advisories/${slug}$`), cap: 2500 },
  { name: 'lessons', route: new RegExp(`^/courses/ccna/lessons/${slug}$`), cap: 100 },
];
const hiddenDispositions = new Set(['no-current-record', 'draft', 'approved', 'review', 'reviewed', 'needs_review', 'rejected', 'withdrawn', 'deleted', 'archived']);
const publicCatalogStates = new Set(['verified-public-source', 'verified-bundled-source']);
const mediaTypes = new Map([['image/jpeg', 'jpg'], ['image/png', 'png'], ['image/webp', 'webp']]);
const securityHeaders = ['content-security-policy', 'cross-origin-embedder-policy', 'cross-origin-opener-policy',
  'cross-origin-resource-policy', 'permissions-policy', 'referrer-policy', 'strict-transport-security', 'x-content-type-options', 'x-frame-options'];
const maxArtifactBytes = 2 * 1024 * 1024;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const canonicalUrl = path => new URL(path, site).href;
export const migrationPaths = Object.freeze([...inventory.urls.map(({ path }) => path), sitemapPath]);

// The caller opens one REPEATABLE READ READ ONLY transaction and closes it
// before protected HTTP rendering. The inventory includes withdrawn and owned
// draft slugs so that neither a cached route nor a bundled copy can reappear.
export async function captureMigrationRefreshInputs(client, inventoryOptions, scopeOptions) {
  const scope = await exportCurrentScope(client, scopeOptions);
  const catalog = await capturePublicationInventory(client, inventoryOptions);
  return { scope, catalog };
}

function currentCatalog(catalog) {
  assert.equal(catalog?.schemaVersion, 1, 'A bounded current publication inventory is required');
  const entries = new Map();
  for (const { name, route, cap } of families) {
    const rows = catalog.families?.[name]?.entries;
    assert(Array.isArray(rows) && rows.length <= cap * 2, `Missing or oversized ${name} inventory`);
    assert(rows.filter(({ state }) => publicCatalogStates.has(state)).length <= cap, `Too many public ${name} for one snapshot`);
    for (const row of rows) {
      assert(route.test(row.path) && !entries.has(row.path), 'Unexpected or duplicate current publication');
      assert(typeof row.state === 'string');
      entries.set(row.path, row);
    }
  }
  return entries;
}

function date(value) {
  assert(typeof value === 'string' || value instanceof Date, 'Missing publication timestamp');
  const result = new Date(value);
  assert(Number.isFinite(result.valueOf()), 'Invalid publication timestamp');
  return result;
}

function documentUrl(value) {
  const url = new URL(value);
  assert(url.origin === site && !url.username && !url.password && !url.search && !url.hash,
    `Invalid sitemap URL: ${url.pathname}`);
  assert(!/^\/(?:_next|admin|api|assets|blog|portal|service)(?:\/|$)/i.test(url.pathname)
    && !/(?:\.[^/]+|\/(?:opengraph-image|social-image|visual))$/i.test(url.pathname), `Non-document sitemap URL: ${url.pathname}`);
  return url;
}

function buildRootSitemap(entries, staticSitemap, staticDetailPaths, refreshedImages) {
  assert(Array.isArray(staticSitemap) && staticSitemap.length > 0 && staticSitemap.length <= 750);
  assert(Array.isArray(staticDetailPaths) && staticDetailPaths.length <= 100);
  assert(staticDetailPaths.every(path => families[0].route.test(path)), 'Unexpected immutable Resource path');
  const immutableDetails = new Set(staticDetailPaths);
  const rows = new Map();
  for (const item of staticSitemap) {
    const { href, pathname } = documentUrl(item.location);
    if (families.some(({ route }) => route.test(pathname)) && !immutableDetails.has(pathname)) continue;
    if (entries.has(pathname)) continue;
    assert(!rows.has(href), 'Duplicate approved sitemap URL');
    rows.set(href, { location: href, lastmod: item.lastmod ? date(item.lastmod).toISOString() : undefined,
      images: item.images?.map(location => {
        const image = new URL(location);
        assert(image.origin === site && !image.username && !image.password && !image.search && !image.hash);
        assert(!/^\/(?:admin|api|portal)(?:\/|$)/i.test(image.pathname));
        return image.href;
      }) ?? [] });
  }
  assert(rows.has(site + '/') && rows.has(canonicalUrl(watchPath)), 'The reviewed homepage and FortiGate watch URL are required');
  for (const entry of entries.values()) {
    if (!publicCatalogStates.has(entry.state)) continue;
    const { href } = documentUrl(canonicalUrl(entry.path));
    const images = refreshedImages.has(entry.path) ? [canonicalUrl(refreshedImages.get(entry.path))] : [];
    rows.set(href, { location: href, lastmod: date(entry.revisionCreatedAt ?? entry.updatedAt).toISOString(), images });
  }
  const ordered = [...rows.values()].sort((a, b) => a.location < b.location ? -1 : a.location > b.location ? 1 : 0);
  const bytes = Buffer.from(renderSitemap([ordered]));
  assert(bytes.length <= maxArtifactBytes, 'Sitemap exceeds the publication artifact limit');
  const parsed = readSitemap(bytes.toString('utf8'));
  assert.deepEqual(parsed.map(entry => entry.location), ordered.map(entry => entry.location), 'Root sitemap changed during serialization');
  return { bytes, urlCount: parsed.length };
}

const xml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

function feedText(value, max) {
  assert(typeof value === 'string' && Buffer.byteLength(value) <= max && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value), 'Invalid feed field');
  return xml(value);
}

function buildFeed(scope, entries) {
  assert(Array.isArray(scope.feed) && scope.feed.length <= 100, 'Unexpected RSS candidate count');
  const included = new Set();
  const items = [];
  for (const row of scope.feed) {
    const path = `/security-advisories/${row.slug}`;
    assert(families[1].route.test(path) && !included.has(path), 'Invalid or duplicate RSS candidate');
    included.add(path);
    if (row.status !== 'published' || entries.get(path)?.state !== 'verified-public-source') continue;
    const url = canonicalUrl(path);
    items.push(`<item><title>${feedText(row.title, 1000)}</title><link>${xml(url)}</link><guid isPermaLink="true">${xml(url)}</guid><description>${feedText(row.summary, 16384)}</description><pubDate>${date(row.vendorPublishedAt).toUTCString()}</pubDate><category>${feedText(row.severity, 100)}</category></item>`);
  }
  const body = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>QCS Security Advisory Desk</title><link>${site}/security-advisories</link><description>Source-verified network vulnerability and vendor patch intelligence.</description><language>en-in</language><lastBuildDate>${date(scope.capturedAt).toUTCString()}</lastBuildDate>${items.join('')}</channel></rss>`;
  return { bytes: Buffer.from(body), itemCount: items.length };
}

async function boundedResponse(response, path, maxBytes = maxArtifactBytes) {
  assert(response instanceof Response, `Missing protected renderer response: ${path}`);
  const declared = response.headers.get('content-length');
  if (response.status !== 200 || response.redirected || !response.body || response.headers.has('set-cookie')
    || (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes))) {
    await response.body?.cancel();
    throw new Error(`Protected renderer did not return an admissible public artifact: ${path}`);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      assert(length <= maxBytes, `Protected renderer exceeded the artifact limit: ${path}`);
      chunks.push(value);
    }
    assert(length > 0, `Protected renderer returned an empty artifact: ${path}`);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, length);
}

function publicChange(target, bytes, mime, response) {
  assert(bytes instanceof Buffer && bytes.length > 0 && bytes.length <= maxArtifactBytes, target.path);
  if (target.kind !== 'rss' || bytes.includes('<item>')) {
    if (target.kind !== 'sitemap') validatePayload(target, mime, bytes);
  }
  const headers = { 'x-content-type-options': 'nosniff' };
  for (const name of securityHeaders) {
    const value = response?.headers.get(name);
    if (value) headers[name] = value;
  }
  return { path: target.path, bytes, mime, expectedSha256: sha256(bytes), state: 'public', headers: normalizePublicationHeaders(headers) };
}

function exactRevision(target, scoped, entry) {
  assert(entry?.state === 'verified-public-source', `Missing verified current publication: ${target.path}`);
  assert.equal(String(entry.revision), scoped.revision, `Scope and catalog revisions differ: ${target.path}`);
  assert.equal(date(entry.revisionCreatedAt ?? entry.updatedAt).toISOString(), scoped.revisionAt,
    `Scope and catalog revision times differ: ${target.path}`);
}

function verifyHtml(target, scoped, entry, bytes) {
  assert(validDigest(entry.contentHash) && entry.contentHash === scoped.contentHash, 'Advisory content identity mismatch');
  const html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const title = xml(scoped.title).replace(/&apos;/g, '&#x27;');
  assert(html.includes(`<h1>${title}</h1>`), 'Protected HTML has a different advisory title');
  assert.match(scoped.revision, /^\d+$/);
  assert.match(html, new RegExp(`Revision(?:\\s|<!-- -->)+${scoped.revision}(?=\\s|</|<!--)`), 'Protected HTML has a different advisory revision');
  assert(html.includes(`"dateModified":"${scoped.revisionAt}"`), 'Protected HTML has a different advisory revision date');
  assert.doesNotMatch(html, /<meta(?=[^>]*\bname=["'](?:robots|googlebot|bingbot)["'])(?=[^>]*\bcontent=["'][^"'<>]*\b(?:noindex|none)\b)[^>]*>/i,
    `The current advisory document cannot be indexed: ${target.path}`);
}

function approvedMedia(scoped, candidates) {
  const media = scoped.media;
  if (media?.payloadCandidate) {
    const bytes = candidates.get(media.payloadCandidate);
    assert(bytes && validDigest(media.payloadSha256) && sha256(bytes) === media.payloadSha256
      && bytes.length === media.databaseBytes, 'Database media bytes differ from the scoped revision');
    if (media.approvedStaticIdentity) assert.equal(media.payloadSha256, media.approvedStaticIdentity.sha256, 'Conflicting approved editorial image digests');
    return { media, bytes };
  }
  if (!media?.approvedStaticIdentity) return null;
  const { assetPath, bytes, sha256: expectedSha256 } = media.approvedStaticIdentity;
  assert(validDigest(expectedSha256) && mediaTypes.has(media.mimeType)
    && assetPath === `/assets/${expectedSha256}.${mediaTypes.get(media.mimeType)}`
    && Number.isSafeInteger(bytes) && bytes > 0 && bytes <= maxArtifactBytes, 'Invalid approved image identity');
  return { media, maxBytes: bytes, expectedSha256 };
}

export function resourceImageProof(path, entry) {
  assert(validDigest(entry.contentSha256), 'A source digest is required for a generated Resource image');
  return sha256(JSON.stringify({ path, revision: entry.revision ?? null, updatedAt: date(entry.updatedAt).toISOString(),
    contentSha256: entry.contentSha256 }));
}

// `render` is a server-only callback bound to the immutable, protected Vercel
// deployment. It accepts only the fixed route or an exact approved media ID.
// For procedurally generated Resource artwork, the protected handler must
// compute the revision proof from the same content passed into its renderer.
export async function buildMigrationRefresh({ scope, catalog, staticSitemap, staticDetailPaths = [], render, readApprovedAsset, onlyPaths,
  previous = { entries: {}, tombstones: {} } }) {
  assert(typeof render === 'function' && Array.isArray(scope?.routes) && Array.isArray(scope.files), 'A current scope and protected renderer are required');
  assert(scope.routes.length <= 16 && scope.files.length <= 15);
  const scopedByPath = new Map(scope.routes.map(row => [row.path, row]));
  assert.equal(scopedByPath.size, scope.routes.length, 'Duplicate scoped publication route');
  const candidates = new Map(scope.files.map(({ name, bytes }) => [name, bytes]));
  assert.equal(candidates.size, scope.files.length, 'Duplicate scoped image bytes');
  const entries = currentCatalog(catalog);
  const selected = new Set(onlyPaths ?? migrationPaths);
  assert(selected.size > 0 && [...selected].every(path => migrationPaths.includes(path)), 'Invalid scoped artifact selection');
  const orderedSelection = migrationPaths.filter(path => selected.has(path));
  const changes = [];
  const proofs = [];
  const withdraw = [];
  const restore = [];
  const refreshedImages = new Map();
  let rssItems;

  const add = (change, proof) => {
    changes.push(change);
    proofs.push({ path: change.path, ...proof });
    if (change.remove && previous.entries[change.path]) withdraw.push(change.path);
    if (!change.remove && previous.tombstones[change.path]) restore.push(change.path);
  };
  for (const target of inventory.urls) {
    if (!selected.has(target.path)) {
      const entry = previous.entries[target.path];
      const owner = target.path.replace(/\/visual$/, '');
      if (target.kind === 'hero-image' && entry?.state === 'public' && mediaTypes.has(entry.mime.split(';', 1)[0])
        && publicCatalogStates.has(entries.get(owner)?.state)) refreshedImages.set(owner, target.path);
      continue;
    }
    if (target.kind === 'rss') {
      const { bytes, itemCount } = buildFeed(scope, entries);
      rssItems = itemCount;
      const change = publicChange(target, bytes, 'application/rss+xml; charset=utf-8');
      add(change, { source: 'bounded-advisory-index', sha256: change.expectedSha256 });
      continue;
    }
    const scoped = scopedByPath.get(target.path);
    assert(scoped && scoped.kind === target.kind && scoped.optional === false, `Missing required current scope: ${target.path}`);
    const owner = target.path.replace(/\/(?:visual|opengraph-image)$/, '');
    const entry = entries.get(owner);
    if (hiddenDispositions.has(scoped.disposition) || (scoped.disposition === 'check-bundled-source' && !entry)) {
      assert(!entry || !publicCatalogStates.has(entry.state), `Conflicting publication ownership: ${owner}`);
      add({ path: target.path, remove: true }, { source: 'nonpublic-owner', reason: scoped.disposition });
      continue;
    }
    if (scoped.disposition === 'check-bundled-source') {
      assert.equal(entry?.state, 'verified-bundled-source', `The Resource's bundled copy is not public: ${owner}`);
    } else {
      assert(['needs-public-render-verification', 'matching-image-unavailable'].includes(scoped.disposition),
        `Current route requires catalog or release verification: ${target.path}`);
      exactRevision(target, scoped, entry);
    }

    if (target.kind === 'html') {
      const response = await render(target.path, { kind: target.kind, revision: scoped.revision,
        revisionAt: scoped.revisionAt, sourceContentHash: scoped.contentHash });
      const bytes = await boundedResponse(response, target.path);
      assert.match(response.headers.get('content-type') ?? '', /^text\/html(?:;|$)/i);
      verifyHtml(target, scoped, entry, bytes);
      const change = publicChange(target, bytes, 'text/html; charset=utf-8', response);
      add(change, { source: 'verified-advisory-html', revision: scoped.revision, revisionAt: scoped.revisionAt, sha256: change.expectedSha256 });
      continue;
    }

    const approved = approvedMedia(scoped, candidates);
    if (!approved && owner.startsWith('/security-advisories/')) {
      assert.equal(scoped.disposition, 'matching-image-unavailable', `Missing editorial image evidence: ${target.path}`);
      add({ path: target.path, remove: true }, { source: 'no-ready-advisory-image', revision: scoped.revision });
      continue;
    }
    let bytes = approved?.bytes;
    let mime = approved?.media.mimeType;
    let response;
    if (approved && !bytes) {
      const { media, maxBytes, expectedSha256 } = approved;
      const proof = { kind: target.kind, revision: scoped.revision, revisionAt: scoped.revisionAt, expectedSha256 };
      if (readApprovedAsset) response = await readApprovedAsset(media.approvedStaticIdentity.assetPath, proof);
      else {
        assert.match(media.editorialId ?? '', /^[A-Za-z0-9_-]{6,100}$/);
        const variant = target.kind === 'hero-image' ? 'hero' : 'social';
        const generation = date(media.generation).toISOString();
        const query = new URLSearchParams({ variant, v: generation });
        response = await render(`/api/editorial-media/${media.editorialId}?${query}`, proof);
      }
      bytes = await boundedResponse(response, target.path, maxBytes);
      assert.equal(response.headers.get('content-type')?.split(';', 1)[0], mime, 'Approved editorial image MIME differs');
      assert(bytes.length === maxBytes && sha256(bytes) === expectedSha256, 'Approved editorial image bytes differ');
    }
    if (!approved) {
      const proof = resourceImageProof(target.path, entry);
      response = await render(target.path, { kind: target.kind, revision: scoped.revision, revisionAt: scoped.revisionAt, resourceImageProof: proof });
      if (response.headers.get('x-qcs-source-proof') !== proof) {
        await response.body?.cancel();
        throw new Error(`Resource artwork lacks current snapshot proof: ${target.path}`);
      }
      bytes = await boundedResponse(response, target.path);
      mime = response.headers.get('content-type')?.split(';', 1)[0];
    }
    assert(mediaTypes.has(mime), 'Unsupported editorial image type');
    const change = publicChange(target, bytes, mime, response);
    add(change, { source: approved ? 'revision-bound-editorial-image' : 'revision-bound-resource-artwork',
      revision: scoped.revision, revisionAt: scoped.revisionAt, sha256: change.expectedSha256 });
    if (target.kind === 'hero-image') refreshedImages.set(owner, target.path);
  }

  let sitemapUrls;
  if (selected.has(sitemapPath)) {
    const { bytes, urlCount } = buildRootSitemap(entries, staticSitemap, staticDetailPaths, refreshedImages);
    sitemapUrls = urlCount;
    const root = publicChange({ path: sitemapPath, kind: 'sitemap' }, bytes, 'application/xml; charset=utf-8');
    add(root, { source: 'current-publication-inventory', sha256: root.expectedSha256 });
  }
  assert.deepEqual(changes.map(({ path }) => path), orderedSelection);
  const receipt = { capturedAt: date(scope.capturedAt).toISOString(), sitemapUrls, rssItems, proofs };
  return { changes, affected: orderedSelection, withdraw, restore, receipt, receiptSha256: sha256(JSON.stringify(receipt)) };
}
