import migration from '../../qcs-gsc-5xx-migration/expected-urls.json' with { type: 'json' };
import {
  PublicationError, beginMutation, commitMutation, manifestPayload, publicationWithdrawalDependencies,
  requestKey, validDigest, validEditorialMediaOwner,
} from './registry.mjs';

const root = '/sitemap.xml';
const feed = '/security-advisories/feed.xml';
const htmlMime = 'text/html; charset=utf-8';
const xmlMime = 'application/xml; charset=utf-8';
const rssMime = 'application/rss+xml; charset=utf-8';
const imageMimes = ['image/jpeg', 'image/png', 'image/webp'];
const maximumActiveEntries = 21;
const pathMimes = new Map([[root, [xmlMime]]]);
const ownerVariants = new Map();
for (const { path, kind } of migration.urls) {
  if (kind === 'html') pathMimes.set(path, [htmlMime]);
  else if (kind === 'rss') pathMimes.set(path, [rssMime]);
  else {
    const [owner, suffix] = [path.slice(0, path.lastIndexOf('/')), path.split('/').at(-1)];
    const variant = suffix === 'visual' ? 'hero' : 'social';
    if ((kind === 'hero-image' && suffix !== 'visual') ||
      (kind === 'social-image' && suffix !== 'opengraph-image') || !['hero-image', 'social-image'].includes(kind)) {
      throw new Error(`Unexpected migration route ${path}`);
    }
    pathMimes.set(path, imageMimes);
    ownerVariants.set(`${owner}:${variant}`, path);
  }
}
if (pathMimes.size !== 12 || ownerVariants.size !== 9 || !pathMimes.has(feed)) {
  throw new Error('The production publication scope must contain the eleven migration routes and the root sitemap');
}

export const canonicalPublicationPaths = Object.freeze([...pathMimes.keys()].sort());

const guardedQuery = ['preview', 'draft', '_rsc', 'v', 'variant', 'revision', 'token', 'signature'];
const guardedHeaders = ['rsc', 'next-router-state-tree', 'next-router-prefetch', 'next-router-segment-prefetch', 'authorization'];
const previewCookie = /(?:^|;\s*)(?:__prerender_bypass|__next_preview_data)=/;
const mediaPrefix = '/api/editorial-media/';

function require(condition, message, status = 409) {
  if (!condition) throw new PublicationError(message, status);
}

function exactMediaKey(key) {
  return typeof key === 'string' && key.length <= 200 && key.startsWith(mediaPrefix) &&
    requestKey(new URL(key, 'https://publication.invalid')) === key;
}

function sortedRoutes(input) {
  require(Array.isArray(input) && input.length <= 32 && new Set(input).size === input.length &&
    input.every(path => pathMimes.has(path) || exactMediaKey(path)), 'Invalid scoped publication routes', 400);
  return [...input].sort();
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function canonicalImageFor(key, owner) {
  if (!validEditorialMediaOwner(key, owner)) return undefined;
  const variant = new URL(key, 'https://publication.invalid').searchParams.get('variant');
  return ownerVariants.get(`${owner}:${variant}`);
}

function verifyPairedWithdrawal(state, affected, withdraw) {
  for (const path of withdraw) {
    // The base registry verifies affected dependencies and public owner HTML when they are in the registry.
    require(state.entries[path], 'Only active scoped paths may be withdrawn');
    for (const [key, entry] of Object.entries(state.entries)) {
      const boundImage = canonicalImageFor(key, entry.owner);
      if (boundImage === path || (entry.owner === path && boundImage)) {
        require(withdraw.includes(key) && affected.includes(key), 'The active versioned image must be withdrawn with its public alias');
      }
    }
  }
}

export function scopedRequestKey(url, request) {
  if (guardedHeaders.some(header => request.headers.has(header)) || previewCookie.test(request.headers.get('cookie') ?? '')) return null;
  if (pathMimes.has(url.pathname)) return guardedQuery.some(key => url.searchParams.has(key)) ? null : url.pathname;
  if (url.pathname.startsWith(mediaPrefix)) return requestKey(url);
  return null;
}

function findIntent(state, id) {
  if (state.pending && state.pending.id === id) return state.pending;
  return state.latest && state.latest.id === id ? state.latest.intent : null;
}

export function beginScopedPublication(state, input, env) {
  require(input && (input.unresolved === undefined || typeof input.unresolved === 'boolean'), 'Invalid publication intent', 400);
  const affected = sortedRoutes(input.affected);
  const withdraw = sortedRoutes(input.withdraw ?? []);
  const restore = sortedRoutes(input.restore ?? []);
  const prior = findIntent(state, input.id);
  if (prior?.initialAffected) {
    require(input.unresolved === true && prior.baseGeneration === input.baseGeneration && !withdraw.length && !restore.length &&
      same(prior.initialAffected, affected), 'Event ID already used with a different initial fence');
    return state;
  }
  if (input.unresolved) {
    require(state.generation > 0 && !prior && !withdraw.length && !restore.length, 'An unresolved fence cannot include a withdrawal or restore');
    const next = beginMutation(state, { ...input, affected });
    return { ...next, pending: { ...next.pending, unresolved: true, initialAffected: affected } };
  }
  if (!state.generation) {
    require(validDigest(env.QCS_INITIAL_MANIFEST_SHA256), 'The initial publication manifest has not been approved', 503);
    require(canonicalPublicationPaths.every(path => affected.includes(path)) && !withdraw.length && !restore.length,
      'The initial generation must fence all twelve canonical routes');
  }
  if (!prior) verifyPairedWithdrawal(state, affected, withdraw);
  return beginMutation(state, { ...input, affected, withdraw, restore });
}

export function refineScopedPublication(state, input) {
  require(input && typeof input.id === 'string' && Number.isSafeInteger(input.baseGeneration), 'Invalid refinement intent', 400);
  const prior = findIntent(state, input.id);
  require(prior?.initialAffected && input.baseGeneration === prior.baseGeneration, 'Refinement requires the matching unresolved publication fence');
  const additions = sortedRoutes(input.affected ?? []);
  require(additions.every(path => prior.initialAffected.includes(path) || exactMediaKey(path)), 'Refinement may add only exact versioned media aliases');
  const affected = sortedRoutes([...new Set([...prior.initialAffected, ...additions])]);
  const withdraw = sortedRoutes(input.withdraw ?? []);
  const restore = sortedRoutes(input.restore ?? []);
  if (!prior.unresolved) {
    require(same(prior.affected, affected) && same(prior.withdraw, withdraw) && same(prior.restore, restore),
      'Event ID already refined with different routes');
    return state;
  }
  require(state.pending === prior, 'Refinement requires an active publication fence');
  verifyPairedWithdrawal(state, affected, withdraw);
  const next = beginMutation({ ...state, pending: null }, { ...input, affected, withdraw, restore });
  return { ...next, pending: { ...next.pending, initialAffected: prior.initialAffected } };
}

function refreshReceipts(input) {
  if (input.refreshReceipts === undefined) return {};
  const receipts = input.refreshReceipts;
  require(receipts && typeof receipts === 'object' && !Array.isArray(receipts), 'Invalid XML refresh receipts', 400);
  for (const [path, receipt] of Object.entries(receipts)) {
    require((path === root || path === feed) && receipt && validDigest(receipt.digest), 'Invalid XML refresh receipt', 400);
    require(sortedRoutes(receipt.withdrawals).length > 0, 'An XML refresh receipt needs its covered aliases', 400);
  }
  return receipts;
}

export function scopedManifestPayload(input) {
  const receipts = refreshReceipts(input);
  if (!Object.keys(receipts).length) return manifestPayload(input.entries, input.headerProfiles);
  return { entries: input.entries, ...(input.headerProfiles ? { headerProfiles: input.headerProfiles } : {}), refreshReceipts: receipts };
}

function xmlReferences(body, aliases) {
  const decoded = body.replace(/&#(x[\da-f]+|\d+);/gi, (entity, code) => {
    const value = code[0].toLowerCase() === 'x' ? Number.parseInt(code.slice(1), 16) : Number(code);
    return Number.isInteger(value) && value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : entity;
  }).replaceAll('&amp;', '&').replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&lt;', '<').replaceAll('&gt;', '>');
  const references = decoded.matchAll(/\/(?:api\/editorial-media|security-advisories|resources)\/[^\s<>"'\])}]+/g);
  return Array.from(references, ([reference]) => {
    const url = new URL(reference, 'https://www.qcsstudio.com');
    return requestKey(url) ?? url.pathname;
  }).some(key => aliases.includes(key));
}

function approvesUnchangedIndex(state, receipts, artifacts, path, entry) {
  const receipt = receipts[path];
  if (!receipt || receipt.digest !== entry.digest) return false;
  const covered = state.pending.withdraw.filter(withdrawal => publicationWithdrawalDependencies(state, withdrawal).includes(path));
  if (!covered.length || !covered.every(alias => pathMimes.get(alias) === imageMimes || exactMediaKey(alias)) ||
    !same(covered, [...receipt.withdrawals].sort())) return false;
  const xml = artifacts.get(entry.digest);
  const rootElement = path === root ? 'urlset' : 'rss';
  return typeof xml === 'string' && new RegExp(`^\\s*(?:<\\?xml[^>]*\\?>\\s*)?<${rootElement}(?:\\s|>)`).test(xml) &&
    new RegExp(`</${rootElement}>\\s*$`).test(xml) && !xmlReferences(xml, covered);
}

export function commitScopedPublication(state, input, hasArtifact, env, refreshArtifacts = new Map()) {
  if (state.latest?.id === input?.id) return commitMutation(state, input, hasArtifact);
  if (!state.generation) {
    require(validDigest(env.QCS_INITIAL_MANIFEST_SHA256) && input?.manifestSha256 === env.QCS_INITIAL_MANIFEST_SHA256,
      'The proposed initial publication manifest does not match the approved digest');
  }
  require(Array.isArray(input?.entries) && input.entries.length <= maximumActiveEntries, 'Invalid scoped publication manifest', 400);
  const receipts = refreshReceipts(input);
  const manifestImages = new Set();
  for (const entry of input.entries) {
    const canonicalMimes = pathMimes.get(entry?.path);
    if (canonicalMimes) {
      require(canonicalMimes.includes(entry.mime) && entry.owner === undefined, 'Unexpected canonical publication MIME or owner', 400);
      continue;
    }
    const canonical = canonicalImageFor(entry?.path, entry?.owner);
    require(canonical && !manifestImages.has(canonical), 'Versioned image requires one exact approved canonical image slot', 400);
    manifestImages.add(canonical);
  }
  const next = commitMutation(state, input, hasArtifact, {
    hasPublishedOwner: (entries, key, entry) => {
      const image = entries[canonicalImageFor(key, entry.owner)];
      return image?.state === 'public' && image.digest === entry.digest && image.mime === entry.mime;
    },
    acceptUnchangedIndex: (path, entry) => approvesUnchangedIndex(state, receipts, refreshArtifacts, path, entry),
  });
  require(next.entries[root]?.state === 'public' && next.entries[feed]?.state === 'public', 'The root sitemap and RSS feed must remain public');
  for (const path of canonicalPublicationPaths) {
    require(next.entries[path]?.state === 'public' || (state.generation > 0 && next.tombstones[path]),
      'Every scoped route must be published or explicitly withdrawn');
  }
  return next;
}

export const productionScope = {
  key: scopedRequestKey,
  begin: beginScopedPublication,
  refine: refineScopedPublication,
  commit: commitScopedPublication,
  manifest: scopedManifestPayload,
  maxArtifacts: maximumActiveEntries * 2,
  originNoindex: true,
  status: entry => entry.state === 'withdrawn-notice' ? 410 : 200,
  refreshArtifactDigests: input => [...new Set(Object.values(refreshReceipts(input)).map(receipt => receipt.digest))],
  cacheControl: (key, entry) => key === feed && entry.state === 'public' ? 'public, max-age=300, stale-while-revalidate=300' : 'no-store',
};
