import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalPublicationPaths, scopedManifestPayload } from '../qcs-all-public-cloudflare-20261128/publication-worker/production-scope.mjs';
import { normalizePublicationHeaders, publicationWithdrawalDependencies, requestKey, validDigest } from '../qcs-all-public-cloudflare-20261128/publication-worker/registry.mjs';

const root = '/sitemap.xml';
const feed = '/security-advisories/feed.xml';
const indexes = new Set([root, feed]);
const idPattern = /^qcs-xid-([0-9]{1,20})-[a-f0-9]{16}$/;
const digestBytes = bytes => createHash('sha256').update(bytes).digest('hex');
const sorted = items => [...new Set(items)].sort();

function aliasCanonical(path, owner) {
  if (!owner || !path.startsWith('/api/editorial-media/')) return null;
  const variant = new URL(path, 'https://www.qcsstudio.com').searchParams.get('variant');
  return variant === 'hero' ? `${owner}/visual` : variant === 'social' ? `${owner}/opengraph-image` : null;
}

function affectedRoutes(state, changed) {
  assert(changed.length > 0 && changed.every(path => canonicalPublicationPaths.includes(path)));
  const routes = new Set(changed);
  for (const path of changed) {
    if (indexes.has(path)) continue;
    routes.add(root);
    if (path.startsWith('/security-advisories/')) routes.add(feed);
  }
  for (const [path, { owner }] of Object.entries(state.entries)) {
    const canonical = aliasCanonical(path, owner);
    if (canonical && (routes.has(owner) || routes.has(canonical))) routes.add(path);
  }
  return sorted(routes);
}

function manifestFor(state, intent, changes, refreshReceipts) {
  const entries = new Map(Object.entries(state.entries));
  const profiles = new Map(Object.entries(state.headerProfiles ?? {}));
  const existing = new Set([...entries.values()].map(entry => entry.digest));
  const toStage = new Map();
  const seen = new Set();
  for (const change of changes) {
    assert(intent.affected.includes(change.path) && !seen.has(change.path), 'Refresh returned an unexpected or duplicate artifact');
    seen.add(change.path);
    if (change.remove) {
      entries.delete(change.path);
      continue;
    }
    assert(Buffer.isBuffer(change.bytes) && change.bytes.length > 0 && change.bytes.length <= 2 * 1024 * 1024);
    const digest = digestBytes(change.bytes);
    assert.equal(digest, change.expectedSha256);
    const prior = entries.get(change.path);
    const headers = normalizePublicationHeaders(change.headers ?? (prior?.headerProfile && profiles.get(prior.headerProfile)));
    const headerProfile = headers ? digestBytes(JSON.stringify(headers)) : undefined;
    if (headerProfile) profiles.set(headerProfile, headers);
    entries.set(change.path, { digest, mime: change.mime, state: 'public', ...(headerProfile && { headerProfile }),
      ...(change.owner && { owner: change.owner }) });
    if (!existing.has(digest)) toStage.set(digest, change.bytes);
  }
  const rows = [...entries.keys()].sort().map(path => ({ path, ...entries.get(path) }));
  const used = sorted(rows.map(row => row.headerProfile).filter(Boolean));
  const manifest = { id: intent.id, entries: rows,
    ...(used.length && { headerProfiles: Object.fromEntries(used.map(id => [id, profiles.get(id)])) }),
    ...(Object.keys(refreshReceipts).length && { refreshReceipts }) };
  manifest.manifestSha256 = digestBytes(JSON.stringify(scopedManifestPayload(manifest)));
  return { manifest, toStage };
}

function refineChanges(state, pending, built, versionedMedia) {
  const affected = new Set(pending.initialAffected ?? pending.affected);
  const changes = built.changes.filter(change => affected.has(change.path));
  const selected = new Map(changes.map(change => [change.path, change]));
  const aliases = new Map();
  for (const { path: proposedPath, owner } of versionedMedia) {
    const key = requestKey(new URL(proposedPath, 'https://www.qcsstudio.com'));
    assert(key === proposedPath && key.startsWith('/api/editorial-media/'), 'Invalid versioned asset');
    const canonical = aliasCanonical(key, owner);
    const artifact = selected.get(canonical);
    if (!artifact || artifact.remove) continue;
    assert(!aliases.has(canonical), 'Multiple versioned assets use the same public image slot');
    aliases.set(canonical, key);
    affected.add(key);
    changes.push({ ...artifact, path: key, owner });
  }
  for (const [path, { owner }] of Object.entries(state.entries)) {
    if (!affected.has(path)) continue;
    const canonical = aliasCanonical(path, owner);
    if (canonical && aliases.get(canonical) !== path) changes.push({ path, remove: true });
  }
  const withdraw = sorted(changes.filter(change => change.remove && state.entries[change.path]).map(change => change.path));
  const restore = sorted(changes.filter(change => !change.remove && state.tombstones[change.path]).map(change => change.path));
  const refreshReceipts = {};
  for (const index of indexes) {
    if (state.entries[index]?.digest !== selected.get(index)?.expectedSha256) continue;
    const withdrawals = withdraw.filter(path => publicationWithdrawalDependencies(state, path).includes(index));
    if (withdrawals.length) refreshReceipts[index] = { digest: state.entries[index].digest, withdrawals };
  }
  return { changes, affected: sorted(affected), withdraw, restore, refreshReceipts };
}

export function scopedPublicationController({ control, eventId, authorize, verifyWriterOutcome, rebuild, acknowledge, drain }) {
  const controller = {
    async fence(change) {
      assert.match(change.transactionId, /^[0-9]{1,20}$/);
      let state = await control.state();
      assert(state.generation > 0, 'The initial Cloudflare publication has not been verified');
      if (state.pending && idPattern.test(state.pending.id)) {
        // A later write in the same CMS request can arrive before Next's after()
        // callback. Release only a proved committed/aborted predecessor, using
        // a fresh independent database snapshot while the new write is private.
        const priorId = state.pending.id;
        try {
          const settled = await (drain ?? controller.refresh)(priorId);
          assert(settled.status !== 'waiting-for-commit', 'Another CMS change is still committing');
        } catch (error) {
          const latest = await control.state().catch(() => null);
          if (latest?.pending || latest?.latest?.id !== priorId) throw error;
        }
        state = await control.state();
      }
      assert(!state.pending, 'Another CMS change is still updating Cloudflare');
      const id = eventId(change.transactionId);
      assert.equal(idPattern.exec(id)?.[1], change.transactionId);
      const intent = { id, baseGeneration: state.generation, affected: affectedRoutes(state, change.affected),
        withdraw: [], restore: [], unresolved: true };
      try {
        const result = await control.begin(intent);
        assert.equal(result.pending, id);
      } catch (error) {
        const refreshed = await control.state().catch(() => null);
        if (refreshed?.pending?.id !== id) throw error;
      }
      const authorized = await authorize({ ...intent, transactionId: change.transactionId });
      assert(authorized.id === id && typeof authorized.payload === 'string' && validDigest(authorized.signature), 'Cloudflare fence authorization has no signature');
      return { id, ...authorized };
    },

    async refresh(id) {
      const identity = idPattern.exec(id);
      assert(identity, 'Use the specific CMS publication event');
      const state = await control.state();
      if (state.latest?.id === id) {
        await acknowledge({ id, generation: state.generation, manifestSha256: state.latest.manifestSha256 });
        return { status: 'already-active', generation: state.generation };
      }
      const pending = state.pending;
      assert(pending?.id === id, 'The Worker fence belongs to a different operation');
      const { outcome, transactionIds, snapshot } = await verifyWriterOutcome({ id, transactionId: identity[1] });
      if (outcome === 'in progress') return { status: 'waiting-for-commit' };
      assert(outcome === 'committed' || outcome === 'aborted', 'The database could not prove the CMS transaction outcome');
      const result = outcome === 'committed'
        ? refineChanges(state, pending, await rebuild(snapshot, state), snapshot.versionedMedia ?? [])
        : { affected: pending.affected, withdraw: [], restore: [], changes: [], refreshReceipts: {} };
      const intent = { id, baseGeneration: pending.baseGeneration, affected: result.affected, withdraw: result.withdraw, restore: result.restore };
      await control.refine(intent);
      const { manifest, toStage } = manifestFor(state, intent, result.changes, result.refreshReceipts);
      for (const [digest, bytes] of toStage) {
        const staged = await control.stage(digest, bytes);
        assert.equal(staged.digest, digest);
      }
      let committed;
      try {
        committed = await control.commit(manifest);
      } catch (error) {
        const active = await control.state().catch(() => null);
        if (active?.latest?.id !== id || active.latest.manifestSha256 !== manifest.manifestSha256) throw error;
        committed = { generation: active.generation, active: id, pending: null };
      }
      assert.deepEqual(committed, { generation: intent.baseGeneration + 1, active: id, pending: null });
      await acknowledge({ id, transactionIds, generation: committed.generation, manifestSha256: manifest.manifestSha256 });
      return { status: outcome === 'aborted' ? 'rolled-back' : 'active', generation: committed.generation };
    },
  };
  return controller;
}
