import assert from 'node:assert/strict';
import staticInventory from './runtime-inventory.json' with { type: 'json' };
import { createPublicationRenderRequest } from '../publication-render-auth.mjs';
import { buildMigrationRefresh, captureMigrationRefreshInputs, migrationPaths }
  from './bundle/qcs-gsc-5xx-migration/refresh-publication.mjs';
import { requestKey } from './bundle/qcs-all-public-cloudflare-20261128/publication-worker/registry.mjs';
import { site } from './bundle/qcs-sitemap-repair/cloudflare/sitemap.mjs';

const digestPattern = /^[a-f0-9]{64}$/;
const maxBytes = 2 * 1024 * 1024;
const allowed = new Set(migrationPaths);
const staticAssetPattern = /^\/assets\/([a-f0-9]{64})\.(?:jpg|png|webp)$/;
const staticOriginPattern = /^qcs-editorial-media(?:-[a-z0-9-]+)?\.[a-z0-9-]+\.workers\.dev$/;
const chunkPattern = /^\/_next\/static\/(?:[A-Za-z0-9_~.-]+\/)+[A-Za-z0-9_~.-]+\.(?:js|css|woff2)$/;
const mediaTypes = { '.js': /^(?:text|application)\/javascript$/, '.css': /^text\/css$/, '.woff2': /^font\/woff2$/ };
const datedAlias = ({ media, kind }) =>
  '/api/editorial-media/' + media.editorialId + '?variant=' + (kind === 'hero-image' ? 'hero' : 'social')
  + '&v=' + encodeURIComponent(media.generation);

function scopedAliases(scope) {
  return scope.routes.filter(row => allowed.has(row.path) && row.media?.editorialId
    && (row.media.payloadCandidate || row.media.approvedStaticIdentity)).map(row => {
    const path = datedAlias(row);
    assert(requestKey(new URL(path, site)) === path, 'Invalid current editorial-media version');
    return { path, owner: row.path.replace(/\/(?:visual|opengraph-image)$/, '') };
  }).sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
}

function readOnlyFetch(fetcher, url, options) {
  assert(url.protocol === 'https:' && !url.username && !url.password && !url.port);
  return fetcher(url, { ...options, redirect: 'error', cache: 'no-store', credentials: 'omit' });
}

async function checked(response, valid, message) {
  if (valid) return response;
  await response.body?.cancel().catch(() => {});
  throw new Error(message);
}

async function htmlBody(response) {
  const size = response.headers.get('content-length');
  await checked(response, size === null || (/^\d+$/.test(size) && Number(size) <= maxBytes), 'Advisory render exceeds the artifact bound.');
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      assert(bytes <= maxBytes, 'Advisory render exceeds the artifact bound.');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks, bytes);
}

async function verifyPublicChunks(fetcher, html, { previewOrigin, previewHeaders } = {}) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(html);
  const chunks = new Map();
  for (const [, value] of text.matchAll(/\b(?:src|href)=["']([^"'<>]+)["']/gi)) {
    if (!/^(?:https?:\/\/[^/]+)?\/_next\/static\//.test(value)) continue;
    const url = new URL(value.replaceAll('&amp;', '&'), site);
    assert(url.origin === site && !url.hash && chunkPattern.test(url.pathname)
      && (!url.search || (/^\?dpl=dpl_[A-Za-z0-9]+$/.test(url.search))), 'Advisory render references a nonpublic build asset.');
    const extension = url.pathname.slice(url.pathname.lastIndexOf('.'));
    chunks.set(url.href, mediaTypes[extension]);
  }
  assert(chunks.size > 0 && chunks.size <= 64 && [...chunks.values()].includes(mediaTypes['.js'])
    && [...chunks.values()].includes(mediaTypes['.css']), 'Advisory build assets are missing or exceed the verification bound.');
  const paths = [...chunks];
  const signal = AbortSignal.timeout(15_000);
  for (let index = 0; index < paths.length; index += 6) {
    await Promise.all(paths.slice(index, index + 6).map(async ([href, mime]) => {
      const canonical = new URL(href);
      const target = previewOrigin ? new URL(canonical.pathname + canonical.search, previewOrigin) : canonical;
      const response = await readOnlyFetch(fetcher, target, { method: 'HEAD', signal,
        ...(previewOrigin && { headers: previewHeaders }) });
      const valid = response.status === 200 && !response.redirected
        && mime.test(response.headers.get('content-type')?.split(';', 1)[0] ?? '');
      await response.body?.cancel().catch(() => {});
      assert(valid, 'An advisory build asset is unavailable at the expected deployment.');
    }));
  }
}

function createTrustedRenderer({ env, fetcher }) {
  return async (path, proof) => {
    const expected = proof.kind === 'html' ? proof.sourceContentHash : proof.resourceImageProof;
    assert(digestPattern.test(expected ?? ''), 'A verified render source identity is required.');
    const { url, headers } = createPublicationRenderRequest({
      origin: 'https://' + env.VERCEL_URL, path, proof, secret: env.QCS_PUBLICATION_RENDER_SECRET,
    });
    const bypass = env.QCS_PUBLICATION_VERCEL_BYPASS || env.VERCEL_AUTOMATION_BYPASS_SECRET;
    if (bypass) {
      assert(/^[A-Za-z0-9_-]{24,256}$/.test(bypass), 'Invalid Vercel Deployment Protection configuration.');
      headers['x-vercel-protection-bypass'] = bypass;
    }
    const response = await readOnlyFetch(fetcher, url, { method: 'GET', headers, signal: AbortSignal.timeout(15_000) });
    await checked(response, response.status === 200 && !response.redirected && response.body && !response.headers.has('set-cookie')
      && /(?:^|,)\s*no-store\b/i.test(response.headers.get('cache-control') ?? '')
      && response.headers.get('x-qcs-source-proof') === expected, 'A protected renderer response failed its source or privacy checks.');
    if (proof.kind !== 'html') return response;
    const bytes = await htmlBody(response);
    const preview = env.VERCEL_ENV === 'preview' ? {
      previewOrigin: url.origin,
      previewHeaders: bypass ? { 'x-vercel-protection-bypass': bypass } : undefined,
    } : undefined;
    await verifyPublicChunks(fetcher, bytes, preview);
    return new Response(bytes, { headers: response.headers });
  };
}

function createApprovedAssetReader({ env, fetcher }) {
  return async (path, { expectedSha256 }) => {
    assert.equal(staticAssetPattern.exec(path)?.[1], expectedSha256, 'An exact editorial asset digest is required.');
    const origin = new URL(env.EDITORIAL_STATIC_ORIGIN ?? '');
    assert(origin.pathname === '/' && !origin.search && !origin.hash && staticOriginPattern.test(origin.hostname)
      && digestPattern.test(env.EDITORIAL_STATIC_TOKEN ?? ''), 'Invalid protected editorial asset configuration.');
    return readOnlyFetch(fetcher, new URL(path, origin), {
      method: 'GET', headers: { Authorization: 'Bearer ' + env.EDITORIAL_STATIC_TOKEN },
      signal: AbortSignal.timeout(15_000),
    });
  };
}

export function createPublicationRuntime({ validators, env = process.env, fetcher = fetch }) {
  assert.equal(typeof fetcher, 'function');
  assert(validators?.bundled instanceof Map && typeof validators.automatedReleaseBySlug === 'function'
    && typeof validators.automatedCandidateHash === 'function' && typeof validators.blogPostSchema?.safeParse === 'function'
    && typeof validators.ccnaLessonContentSchema?.safeParse === 'function', 'Incomplete CMS publication validators.');
  const render = createTrustedRenderer({ env, fetcher });
  const readApprovedAsset = createApprovedAssetReader({ env, fetcher });
  return {
    async captureSnapshot(client) {
      const { scope, catalog } = await captureMigrationRefreshInputs(client, { history: staticInventory.history, validators },
        { includeOptional: false });
      return { scope, catalog, versionedMedia: scopedAliases(scope) };
    },
    rebuild(snapshot, state) {
      const affected = state.pending?.initialAffected ?? state.pending?.affected;
      assert(Array.isArray(affected) && affected.length > 0, 'No pending scoped CMS publication.');
      return buildMigrationRefresh({ scope: snapshot.scope, catalog: snapshot.catalog,
        staticSitemap: staticInventory.staticSitemap, staticDetailPaths: staticInventory.staticDetailPaths,
        render, readApprovedAsset, previous: state, onlyPaths: affected.filter(path => allowed.has(path)),
      });
    },
  };
}
