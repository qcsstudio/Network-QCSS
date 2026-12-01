import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { allowedKey, beginMutation, commitMutation, manifestPayload, normalizePublicationHeaders, validDigest, validEditorialMediaOwner, validMime } from '../publication-worker/registry.mjs';

const maxBytes = 2 * 1024 * 1024;
const maxControlBytes = 384 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');

export class HandoffError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

function requireCondition(condition, message, status) {
  if (!condition) throw new HandoffError(message, status);
}

export function publicationControl({ origin, token, fetcher = fetch }) {
  let endpoint;
  try {
    endpoint = new URL(origin);
  } catch {
    throw new HandoffError('Use the configured HTTPS publication Worker origin');
  }
  requireCondition(endpoint.protocol === 'https:' && endpoint.pathname === '/' && !endpoint.username && !endpoint.password
    && !endpoint.port && !endpoint.search && !endpoint.hash, 'Use the configured HTTPS publication Worker origin');
  requireCondition(validDigest(token), 'Publication control credentials are unavailable');
  async function request(method, suffix, body) {
    const url = new URL('/__qcs-publication/' + suffix, endpoint);
    const headers = { Authorization: 'Bearer ' + token };
    if (Buffer.isBuffer(body)) headers['Content-Type'] = 'application/octet-stream';
    else if (body !== undefined) {
      body = JSON.stringify(body);
      requireCondition(Buffer.byteLength(body) <= maxControlBytes, 'Publication control payload exceeds its limit');
      headers['Content-Type'] = 'application/json';
    }
    let response;
    try {
      response = await fetcher(url, { method, body, headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000) });
    } catch {
      throw new HandoffError('Publication control is unavailable');
    }
    requireCondition(response.ok, 'Publication control rejected the operation', response.status);
    try {
      return await response.json();
    } catch {
      throw new HandoffError('Publication control returned an invalid response');
    }
  }
  return {
    state: () => request('GET', 'state'),
    begin: intent => request('POST', 'begin', intent),
    refine: intent => request('POST', 'refine', intent),
    stage: (digest, bytes) => {
      requireCondition(validDigest(digest) && Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= maxBytes,
        'Invalid publication artifact');
      return request('PUT', 'blobs/' + digest, bytes);
    },
    commit: manifest => request('POST', 'commit', manifest),
  };
}

function normalizedPlan(plan) {
  const { id, changeSha256 } = plan;
  requireCondition(validDigest(changeSha256), 'Use the immutable editorial mutation digest');
  const affected = [...plan.affected].sort();
  const withdraw = [...(plan.withdraw ?? [])].sort();
  const restore = [...(plan.restore ?? [])].sort();
  requireCondition(affected.length > 0 && affected.every(allowedKey), 'A valid affected public route is required');
  return { id, changeSha256, affected, withdraw, restore,
    ...(plan.projected === undefined ? {} : { projected: structuredClone(plan.projected) }) };
}

function matchingCurrentCommit(state, event) {
  if (state.latest?.id !== event.id) return false;
  requireCondition(event.manifest && state.latest.manifestSha256 === event.manifest.manifestSha256,
    'Committed publication event has a different sealed manifest', 409);
  return true;
}

async function assembleManifest(state, event, changes, verifyArtifact) {
  requireCondition(Array.isArray(changes), 'A verified disposition is required for each fenced route');
  const entries = new Map(Object.entries(state.entries));
  const profiles = new Map(Object.entries(state.headerProfiles ?? {}));
  const seen = new Set();
  const blobs = new Map();
  for (const change of changes) {
    requireCondition(event.affected.includes(change.path) && !seen.has(change.path), 'Unexpected or duplicate publication route');
    seen.add(change.path);
    const prior = entries.get(change.path);
    const priorOwner = prior?.owner ?? state.tombstones[change.path]?.owner;
    if (change.remove === true) {
      requireCondition(!change.bytes && !change.expectedSha256 && change.state === undefined && change.mime === undefined
        && change.headers === undefined && change.owner === undefined,
        'A removed route cannot have replacement bytes');
      const removal = priorOwner === undefined ? change : { ...change, owner: priorOwner };
      requireCondition(await verifyArtifact(removal, event.applied) === true, 'Removal was not verified against current publication state');
      entries.delete(change.path);
      continue;
    }
    requireCondition(change.bytes instanceof Uint8Array && change.bytes.byteLength > 0 && change.bytes.byteLength <= maxBytes
      && validMime(change.mime) && validDigest(change.expectedSha256), 'Invalid replacement publication artifact');
    const bytes = Buffer.from(change.bytes);
    const digest = hash(bytes);
    requireCondition(digest === change.expectedSha256, 'Published bytes differ from the verified release');
    const headers = normalizePublicationHeaders(change.headers);
    const owner = change.owner === undefined ? priorOwner : change.owner;
    requireCondition(priorOwner === undefined || owner === priorOwner, 'An editorial media owner cannot change or be removed', 409);
    requireCondition(owner === undefined || (validEditorialMediaOwner(change.path, owner)
      && change.mime.startsWith('image/') && change.state === 'public'),
    'An editorial media owner requires an exact versioned public image and canonical owner path');
    const approval = { ...change, bytes: Buffer.from(bytes), digest, ...(owner !== undefined ? { owner } : {}) };
    requireCondition(await verifyArtifact(approval, event.applied) === true,
      'Artifact was not verified against current publication state');
    if (prior?.headerProfile) {
      const priorHeaders = profiles.get(prior.headerProfile);
      requireCondition(priorHeaders && headers && Object.keys(priorHeaders).every(name => Object.hasOwn(headers, name)),
        'A replacement must preserve verified response security headers');
    }
    const headerProfile = headers ? hash(JSON.stringify(headers)) : undefined;
    if (headerProfile) profiles.set(headerProfile, headers);
    entries.set(change.path, { digest, mime: change.mime, state: change.state, ...(headerProfile ? { headerProfile } : {}),
      ...(owner !== undefined ? { owner } : {}) });
    if (!blobs.has(digest)) blobs.set(digest, bytes);
  }
  requireCondition(seen.size === event.affected.length, 'Missing disposition for a fenced route');
  const manifestEntries = [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([path, entry]) => ({ path, ...entry }));
  const references = [...new Set(manifestEntries.map(entry => entry.headerProfile).filter(Boolean))].sort();
  const headerProfiles = references.length ? Object.fromEntries(references.map(id => [id, profiles.get(id)])) : undefined;
  const manifest = { id: event.id, manifestSha256: hash(JSON.stringify(manifestPayload(manifestEntries, headerProfiles))), entries: manifestEntries,
    ...(headerProfiles ? { headerProfiles } : {}) };
  const alreadyStored = new Set(Object.values(state.entries).map(entry => entry.digest));
  commitMutation(state, manifest, digest => blobs.has(digest) || alreadyStored.has(digest));
  return { manifest, blobs };
}

// The journal must atomically apply the database mutation and its receipt, and
// keep a global active-event constraint until confirmation is recorded.
// See the backend handoff instructions for the journal and builder contracts.
export async function handoffPublication({ plan, journal, control, mutate, build, verifyArtifact, beforeFence }) {
  const intent = normalizedPlan(plan);
  requireCondition(typeof verifyArtifact === 'function', 'Publication artifact verification is required');
  let event = await journal.read(intent.id);
  let state;
  if (!event) {
    state = await control.state();
    if (plan.expectedBaseGeneration !== undefined) {
      requireCondition(state.generation === plan.expectedBaseGeneration,
        'Publication generation changed during dependency planning', 409);
    }
    const workerIntent = { id: intent.id, baseGeneration: state.generation, affected: intent.affected,
      withdraw: intent.withdraw, restore: intent.restore };
    beginMutation(state, workerIntent);
    if (beforeFence) {
      await beforeFence(structuredClone({ eventId: intent.id, changeSha256: intent.changeSha256, applied: intent.projected,
        affected: intent.affected, withdraw: intent.withdraw, restore: intent.restore,
        baseGeneration: state.generation, baseEntries: state.entries }));
      state = await control.state();
      requireCondition(state.generation === workerIntent.baseGeneration, 'Publication generation changed during build preparation', 409);
      beginMutation(state, workerIntent);
    }
    event = await journal.prepare({ ...intent, baseGeneration: state.generation });
  }
  const persistedIntent = normalizedPlan(event);
  requireCondition(isDeepStrictEqual(persistedIntent, intent), 'Event ID was reused for a different mutation', 409);
  if (event.committed) return event.committed;

  state = await control.state();
  if (matchingCurrentCommit(state, event)) {
    return journal.complete(event.id, { generation: state.generation, manifestSha256: event.manifest.manifestSha256 });
  }
  requireCondition(state.generation === event.baseGeneration, 'Publication generation moved before the prior event was reconciled', 409);
  const workerIntent = { id: event.id, baseGeneration: event.baseGeneration, affected: event.affected,
    withdraw: event.withdraw, restore: event.restore };
  if (event.applied || event.manifest) {
    requireCondition(state.pending?.id === event.id, 'Applied mutation no longer has a publication fence', 409);
  }
  beginMutation(state, workerIntent);
  const fenced = await control.begin(workerIntent);
  requireCondition(fenced.pending === event.id && fenced.generation === event.baseGeneration, 'Publication fence was not confirmed', 409);
  event = await journal.applyOnce(event.id, event.projected === undefined ? mutate : async (tx, locked = event) => {
    const applied = await mutate(tx, locked);
    requireCondition(isDeepStrictEqual(applied, locked.projected), 'Saved Resource revision differs from the prepared build', 409);
    return applied;
  });
  requireCondition(event.applied, 'The database mutation receipt is unavailable');
  requireCondition(event.projected === undefined || isDeepStrictEqual(event.applied, event.projected),
    'Saved Resource revision differs from the prepared build', 409);

  if (!event.manifest) {
    state = await control.state();
    requireCondition(state.pending?.id === event.id && state.generation === event.baseGeneration, 'Publication fence was lost', 409);
    const changes = await build({ applied: event.applied, affected: event.affected, withdraw: event.withdraw,
      restore: event.restore, baseEntries: state.entries, eventId: event.id, baseGeneration: event.baseGeneration,
      changeSha256: event.changeSha256 });
    const { manifest, blobs } = await assembleManifest(state, event, changes, verifyArtifact);
    for (const [digest, bytes] of blobs) {
      const staged = await control.stage(digest, bytes);
      requireCondition(staged.stored === true && staged.digest === digest, 'Staged artifact was not confirmed');
    }
    event = await journal.seal(event.id, manifest);
  }
  requireCondition(event.manifest?.id === event.id
    && event.manifest.manifestSha256 === hash(JSON.stringify(manifestPayload(event.manifest.entries, event.manifest.headerProfiles))), 'Publication journal manifest is inconsistent');
  const committed = await control.commit(event.manifest);
  requireCondition(committed.active === event.id && committed.pending === null && committed.generation === event.baseGeneration + 1,
    'Publication commit was not confirmed', 409);
  return journal.complete(event.id, { generation: committed.generation, manifestSha256: event.manifest.manifestSha256 });
}
