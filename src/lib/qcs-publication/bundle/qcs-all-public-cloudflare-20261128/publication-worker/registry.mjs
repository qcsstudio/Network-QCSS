const digestPattern = /^[a-f0-9]{64}$/;
const slug = '[a-z0-9]+(?:-[a-z0-9]+)*';
const ccnaImagePath = new RegExp(`^/courses/ccna/lessons/${slug}/(?:social-image|opengraph-image)$`);
const contentPath = new RegExp(`^/(?:security-advisories/${slug}(?:/(?:visual|opengraph-image))?|resources/${slug}(?:/(?:visual|opengraph-image))?|courses/ccna/lessons/${slug})$`);
const mediaPath = /^\/api\/editorial-media\/[a-zA-Z0-9_-]{6,120}$/;
const editorialMediaPrefix = '/api/editorial-media/';
const editorialOwnerPath = new RegExp(`^/(?:security-advisories|resources)/${slug}$`);
const mediaVersion = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const shellAssets = /^\/_qcs\/(?:advisory|library)\/[a-f0-9]{64}\.(?:css|js|woff2)$/;
const indexes = new Set(['/security-advisories', '/security-advisories/feed.xml', '/resources', '/resources/sitemap.xml', '/courses/ccna', '/intelligence', '/sitemap.xml', '/llms.txt']);
const mimeTypes = new Set(['text/html; charset=utf-8', 'application/rss+xml; charset=utf-8', 'application/xml; charset=utf-8', 'image/jpeg', 'image/png', 'image/webp', 'text/css; charset=utf-8', 'text/plain; charset=utf-8', 'text/javascript; charset=utf-8', 'font/woff2']);
const imageMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const htmlMime = 'text/html; charset=utf-8';
const maxRoutes = 1800;
const securityHeaderNames = new Set([
  'content-security-policy', 'cross-origin-embedder-policy', 'cross-origin-opener-policy',
  'cross-origin-resource-policy', 'permissions-policy', 'referrer-policy',
  'strict-transport-security', 'x-content-type-options', 'x-frame-options',
]);

export class PublicationError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function assert(condition, message, status) {
  if (!condition) throw new PublicationError(message, status);
}

function sortUnique(values) {
  assert(Array.isArray(values) && values.length <= maxRoutes && values.every(allowedKey), 'Invalid affected routes');
  assert(new Set(values).size === values.length, 'Duplicate affected route');
  return [...values].sort();
}

function familyIndexes(path) {
  if (path.startsWith('/security-advisories/')) return ['/security-advisories', '/security-advisories/feed.xml', '/intelligence', '/sitemap.xml'];
  if (path.startsWith('/resources/')) return ['/resources', '/resources/sitemap.xml', '/intelligence', '/sitemap.xml'];
  if (path.startsWith('/courses/ccna/lessons/')) return ['/courses/ccna', '/sitemap.xml', '/llms.txt'];
  return [...indexes];
}

export function validEditorialMediaOwner(key, owner) {
  return typeof key === 'string' && key.startsWith(editorialMediaPrefix) && allowedKey(key)
    && typeof owner === 'string' && owner.length <= 200 && editorialOwnerPath.test(owner);
}

function editorialMediaIdentity(key) {
  return key.slice(0, key.indexOf('?'));
}

export function publicationWithdrawalDependencies(state, path) {
  const owner = state.entries[path]?.owner ?? state.tombstones[path]?.owner;
  return validEditorialMediaOwner(path, owner) ? [owner, ...familyIndexes(owner)] : familyIndexes(path);
}

function requireOwnedMediaWithdrawal(state, withdraw) {
  const ownedImages = new Set(Object.entries(state.entries)
    .filter(([key, entry]) => withdraw.has(entry.owner) && validEditorialMediaOwner(key, entry.owner))
    .map(([key]) => editorialMediaIdentity(key)));
  if (!ownedImages.size) return;
  for (const key of Object.keys(state.entries)) {
    if (key.startsWith(editorialMediaPrefix) && ownedImages.has(editorialMediaIdentity(key))) {
      assert(withdraw.has(key), 'Withdrawal must include the active owned editorial media versions', 409);
    }
  }
}

export function allowedKey(key) {
  if (typeof key !== 'string' || key.length > 200) return false;
  if (indexes.has(key) || contentPath.test(key) || ccnaImagePath.test(key) || shellAssets.test(key)) return true;
  if (!key.startsWith(editorialMediaPrefix)) return false;
  return requestKey(new URL(key, 'https://publication.invalid')) === key;
}

export function requestKey(url) {
  if (mediaPath.test(url.pathname)) {
    const search = url.searchParams;
    const version = search.get('v');
    const variant = search.get('variant');
    if (search.size === 2 && (variant === 'hero' || variant === 'social') && mediaVersion.test(version ?? '')) {
      const date = new Date(version);
      if (Number.isFinite(date.getTime()) && date.toISOString() === version) {
        return `${url.pathname}?variant=${variant}&v=${encodeURIComponent(version)}`;
      }
    }
    return null;
  }
  if (!url.search) return url.pathname;
  if (ccnaImagePath.test(url.pathname) && url.searchParams.size === 1 && mediaVersion.test(url.searchParams.get('v') ?? '')) return url.pathname;
  return null;
}

export function emptyRegistry() {
  return { generation: 0, entries: {}, tombstones: {}, pending: null, latest: null };
}

export function beginMutation(state, input) {
  assert(input && /^[a-z0-9][a-z0-9_-]{7,79}$/.test(input.id), 'Invalid event ID');
  assert(Number.isSafeInteger(input.baseGeneration) && input.baseGeneration >= 0, 'Invalid base generation');
  const affected = sortUnique(input.affected);
  const withdraw = sortUnique(input.withdraw ?? []);
  const restore = sortUnique(input.restore ?? []);
  assert(withdraw.every(path => affected.includes(path) && !indexes.has(path)), 'Withdrawal must fence its affected routes');
  assert(restore.every(path => affected.includes(path) && !withdraw.includes(path)), 'Restore must fence its affected routes');
  const pending = { id: input.id, baseGeneration: input.baseGeneration, affected, withdraw, restore };
  if (state.latest?.id === input.id) {
    assert(JSON.stringify(state.latest.intent) === JSON.stringify(pending), 'Event ID already committed with different routes', 409);
    return state;
  }
  if (state.pending) {
    assert(JSON.stringify(state.pending) === JSON.stringify(pending), 'Another publisher holds the release fence', 409);
    return state;
  }
  assert(state.generation === input.baseGeneration, 'The publication generation changed', 409);
  const withdrawing = new Set(withdraw);
  for (const path of withdraw) {
    for (const dependent of publicationWithdrawalDependencies(state, path)) {
      assert(!state.entries[dependent] || affected.includes(dependent), 'Withdrawal must include each active dependent index', 409);
    }
    for (const variant of ['visual', 'opengraph-image', 'social-image']) {
      const media = `${path}/${variant}`;
      assert(!state.entries[media] || withdrawing.has(media), 'Withdrawal must include the active image variants', 409);
    }
  }
  requireOwnedMediaWithdrawal(state, withdrawing);
  assert(restore.every(path => state.tombstones[path]), 'Only withdrawn routes can be restored', 409);
  return { ...state, pending };
}

export function validDigest(value) {
  return typeof value === 'string' && digestPattern.test(value);
}

export function validMime(value) {
  return mimeTypes.has(value);
}

export function normalizePublicationHeaders(input) {
  if (input === undefined) return undefined;
  assert(input && typeof input === 'object' && !Array.isArray(input), 'Invalid publication security headers');
  const entries = Object.entries(input).sort(([a], [b]) => a.localeCompare(b));
  assert(entries.every(([name, value]) => securityHeaderNames.has(name) && typeof value === 'string' &&
    /^[\x20-\x7e]{1,4096}$/.test(value) && value.trim() === value &&
    (name !== 'x-content-type-options' || value === 'nosniff')), 'Invalid publication security header');
  assert(JSON.stringify(input).length <= 8192, 'Publication security headers exceed their size limit');
  return entries.length ? Object.fromEntries(entries) : undefined;
}

export function manifestPayload(entries, headerProfiles) {
  return headerProfiles && Object.keys(headerProfiles).length ? { entries, headerProfiles } : entries;
}

export function commitMutation(state, input, hasArtifact, {
  hasPublishedOwner = (entries, _key, entry) => entries[entry.owner]?.state === 'public' && entries[entry.owner].mime === htmlMime,
  acceptUnchangedIndex = () => false,
} = {}) {
  assert(input && validDigest(input.manifestSha256), 'Invalid manifest identity');
  if (state.latest?.id === input.id) {
    assert(state.latest.manifestSha256 === input.manifestSha256, 'Event ID already used for another release', 409);
    return state;
  }
  const intent = state.pending;
  assert(intent && input.id === intent.id && state.generation === intent.baseGeneration, 'A matching publication fence is required', 409);
  assert(!intent.unresolved, 'A publication fence requires refinement', 409);
  assert(Array.isArray(input.entries) && input.entries.length <= maxRoutes, 'Invalid release entries');
  const profiles = {};
  const approvedProfiles = input.headerProfiles ?? {};
  assert(typeof approvedProfiles === 'object' && !Array.isArray(approvedProfiles) && Object.keys(approvedProfiles).length <= 256,
    'Invalid publication header profiles');
  for (const [id, headers] of Object.entries(approvedProfiles)) {
    assert(validDigest(id), 'Invalid publication header profile ID');
    profiles[id] = normalizePublicationHeaders(headers);
    assert(profiles[id], 'Empty publication header profile');
  }
  const entries = {};
  const usedProfiles = new Set();
  for (const item of input.entries) {
    assert(item && allowedKey(item.path) && !entries[item.path] && validDigest(item.digest) && validMime(item.mime), 'Invalid artifact entry');
    assert(item.state === 'public' || item.state === 'withdrawn-notice', 'Invalid publication state');
    assert(item.state !== 'withdrawn-notice' || item.mime === htmlMime, 'Withdrawal notices must be HTML');
    assert(hasArtifact(item.digest), 'Artifact bytes were never staged', 409);
    const priorOwner = state.entries[item.path]?.owner ?? state.tombstones[item.path]?.owner;
    assert(priorOwner === undefined || item.owner === priorOwner, 'An editorial media owner cannot change or be removed', 409);
    if (item.owner !== undefined) {
      assert(validEditorialMediaOwner(item.path, item.owner) && imageMimeTypes.has(item.mime) && item.state === 'public',
        'An editorial media owner requires an exact versioned public image and canonical owner path');
    }
    if (item.headerProfile !== undefined) {
      assert(validDigest(item.headerProfile) && Object.hasOwn(profiles, item.headerProfile), 'Unknown publication security header profile');
      usedProfiles.add(item.headerProfile);
    }
    entries[item.path] = { digest: item.digest, mime: item.mime, state: item.state,
      ...(item.headerProfile ? { headerProfile: item.headerProfile } : {}),
      ...(item.owner !== undefined ? { owner: item.owner } : {}) };
  }
  assert(usedProfiles.size === Object.keys(profiles).length, 'Unused publication header profile');
  const mediaOwners = new Map();
  for (const [key, entry] of Object.entries(entries)) {
    if (entry.owner === undefined) continue;
    assert(hasPublishedOwner(entries, key, entry),
      'An owned editorial image needs its public canonical owner in the release', 409);
    const id = editorialMediaIdentity(key);
    const owner = mediaOwners.get(id);
    assert(owner === undefined || owner === entry.owner, 'Editorial media variants must share one canonical owner', 409);
    mediaOwners.set(id, entry.owner);
  }

  const affected = new Set(intent.affected);
  const withdrawing = new Set(intent.withdraw);
  for (const path of new Set([...Object.keys(state.entries), ...Object.keys(entries)])) {
    if (state.entries[path]?.owner && !entries[path]) {
      assert(withdrawing.has(path), 'An owned editorial image requires explicit withdrawal', 409);
    }
    if (!affected.has(path)) {
      const current = state.entries[path];
      const next = entries[path];
      assert(JSON.stringify(current) === JSON.stringify(next) &&
        JSON.stringify(state.headerProfiles?.[current?.headerProfile]) === JSON.stringify(profiles[next?.headerProfile]),
        'An unfenced route would change', 409);
    }
  }

  const tombstones = { ...state.tombstones };
  const generation = state.generation + 1;
  for (const path of intent.withdraw) {
    const previous = state.entries[path];
    const next = entries[path];
    assert(!next || (next.state === 'withdrawn-notice' && next.digest !== previous?.digest), 'Withdrawal retained active bytes', 409);
    const owner = previous?.owner ?? tombstones[path]?.owner;
    tombstones[path] = { generation, ...(owner ? { owner } : {}) };
  }
  for (const path of intent.restore) {
    assert(entries[path]?.state === 'public', 'An approved replacement is required to restore a withdrawn route', 409);
    delete tombstones[path];
  }
  for (const [path, entry] of Object.entries(entries)) {
    assert(!tombstones[path] || entry.state === 'withdrawn-notice', 'Release would revive a withdrawn route', 409);
    assert(entry.state !== 'withdrawn-notice' || tombstones[path], 'Withdrawal notice requires a withdrawal event', 409);
  }
  const dependentIndexes = new Set(intent.withdraw.flatMap(path => publicationWithdrawalDependencies(state, path)).filter(path => indexes.has(path)));
  for (const path of dependentIndexes) {
    const previous = state.entries[path];
    assert(!previous || entries[path]?.digest !== previous.digest || acceptUnchangedIndex(path, entries[path]),
      'Withdrawal requires refreshed archive and sitemap bytes', 409);
  }

  return { generation, entries, ...(usedProfiles.size ? { headerProfiles: profiles } : {}), tombstones, pending: null,
    latest: { id: input.id, manifestSha256: input.manifestSha256, intent } };
}

export function resolveEntry(state, key) {
  if (!allowedKey(key)) return { status: 404 };
  if (state.pending?.affected.includes(key)) return { status: 503 };
  const entry = state.entries[key];
  if (entry) return { status: 200, entry };
  return { status: state.tombstones[key] ? 410 : 404 };
}
