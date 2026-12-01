import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const publicationRenderHeader = 'x-qcs-publication-render';
export const publicationAdvisorySlug = 'google-cloud-advisory-437a7efc603f4ba6';
export const publicationAdvisoryPath = '/security-advisories/' + publicationAdvisorySlug;
const resourceSlugs = new Set([
  'mikrotik-as-a-home-router',
  'cisco-august-19-2026-security-advisory-triage',
]);
const resourcePrefix = '/api/internal/publication-resource/';
const digestPattern = /^[a-f0-9]{64}$/;
const hostPattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/;
const requestLifetimeSeconds = 60;

export const publicationPrivateHeaders = Object.freeze({
  'Cache-Control': 'private, no-store, max-age=0',
  'CDN-Cache-Control': 'no-store',
  'Vercel-CDN-Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
});

export function isPublicationResourceSlug(slug) {
  return resourceSlugs.has(slug);
}

function route(path, kind) {
  if (kind === 'html' && path === publicationAdvisoryPath) return path;
  if (kind !== 'hero-image') return undefined;
  const slug = /^\/resources\/([a-z0-9-]+)\/visual$/.exec(path)?.[1];
  return isPublicationResourceSlug(slug) ? resourcePrefix + slug : undefined;
}

function validAdvisoryRevision(revision, revisionAt) {
  return typeof revision === 'string' && /^[1-9]\d{0,9}$/.test(revision)
    && typeof revisionAt === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(revisionAt)
    && Number.isFinite(Date.parse(revisionAt));
}

function signed(payload, secret) {
  return createHmac('sha256', Buffer.from(secret, 'hex')).update(payload, 'ascii').digest();
}

export function createPublicationRenderRequest({ origin, path, proof, secret, now = Date.now() }) {
  const url = new URL(origin);
  const { kind } = proof;
  const requestPath = route(path, kind);
  const sourceIdentity = kind === 'html' ? proof.sourceContentHash : proof.resourceImageProof;
  const revision = kind === 'html' ? proof.revision : null;
  const revisionAt = kind === 'html' ? proof.revisionAt : null;
  if (url.protocol !== 'https:' || !hostPattern.test(url.hostname) || url.port || url.username
    || url.password || url.pathname !== '/' || url.search || url.hash || !requestPath
    || !digestPattern.test(secret ?? '') || !digestPattern.test(sourceIdentity ?? '')
    || (kind === 'html' && !validAdvisoryRevision(revision, revisionAt)) || !Number.isFinite(now)) {
    throw new Error('Invalid protected publication render request.');
  }
  const expiresAt = Math.floor(now / 1000) + requestLifetimeSeconds;
  const payload = Buffer.from(JSON.stringify(['qcs-render-v1', 'GET', url.hostname, path, kind,
    sourceIdentity, revision, revisionAt, expiresAt])).toString('base64url');
  const token = payload + '.' + signed(payload, secret).toString('base64url');
  return { url: new URL(requestPath, url), headers: { [publicationRenderHeader]: token } };
}

export function verifyPublicationRender({ url, method, header, deployment = process.env.VERCEL_URL,
  secret = process.env.QCS_PUBLICATION_RENDER_SECRET, now = Date.now() }) {
  if (!hostPattern.test(deployment ?? '') || !digestPattern.test(secret ?? '') || typeof header !== 'string'
    || header.length > 1024 || method !== 'GET' || !Number.isFinite(now)) return null;
  const [, payload, signature] = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/.exec(header) ?? [];
  if (!payload) return null;
  const mac = Buffer.from(signature, 'base64url');
  if (mac.toString('base64url') !== signature || !timingSafeEqual(mac, signed(payload, secret))) return null;
  try {
    const claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!Array.isArray(claim) || claim.length !== 9) return null;
    const [purpose, requestMethod, hostname, path, kind, sourceIdentity, revision, revisionAt, expiresAt] = claim;
    const request = new URL(url);
    const currentSeconds = Math.floor(now / 1000);
    if (purpose !== 'qcs-render-v1' || requestMethod !== method || request.protocol !== 'https:'
      || hostname !== deployment || request.host !== deployment || request.username || request.password
      || request.search || request.hash || route(path, kind) !== request.pathname || !digestPattern.test(sourceIdentity)
      || !Number.isSafeInteger(expiresAt) || expiresAt <= currentSeconds
      || expiresAt > currentSeconds + requestLifetimeSeconds
      || (kind === 'html' ? !validAdvisoryRevision(revision, revisionAt) : revision !== null || revisionAt !== null)) {
      return null;
    }
    return { path, kind, sourceIdentity, revision, revisionAt };
  } catch {
    return null;
  }
}

export function publicationResourceProof(path, post, revision, updatedAt) {
  const contentSha256 = createHash('sha256').update(JSON.stringify(post)).digest('hex');
  return createHash('sha256').update(JSON.stringify({
    path, revision: revision ?? null, updatedAt: new Date(updatedAt).toISOString(), contentSha256,
  })).digest('hex');
}
