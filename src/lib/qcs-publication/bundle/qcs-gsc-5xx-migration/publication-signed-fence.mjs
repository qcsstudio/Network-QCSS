import assert from 'node:assert/strict';
import { createHash, createHmac, createSecretKey } from 'node:crypto';
import { allowedKey } from '../qcs-all-public-cloudflare-20261128/publication-worker/registry.mjs';

const databasePattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const xidPattern = /^[1-9][0-9]{0,19}$/;
const keyPattern = /^[a-z0-9][a-z0-9_-]{7,47}$/;

export function signedFenceEventId(databaseId, transactionId) {
  assert.match(databaseId, databasePattern);
  assert.match(transactionId, xidPattern);
  const binding = createHash('sha256').update(`${databaseId}:${transactionId}`).digest('hex').slice(0, 16);
  return `qcs-xid-${transactionId}-${binding}`;
}

function sortedPaths(paths) {
  assert(Array.isArray(paths) && paths.length >= 1 && paths.length <= 384 && new Set(paths).size === paths.length);
  assert(paths.every(allowedKey), 'Invalid publication request identity');
  return [...paths].sort();
}

// Keep this signer in the trusted controller. It reads the authenticated
// Worker state itself and accepts only the exact live fence for this xid.
export function createPublicationReceiptSigner({ databaseId, keyId, verificationKey, control, ttlMs = 45_000, clock = Date.now }) {
  assert.match(databaseId, databasePattern);
  assert.match(keyId, keyPattern);
  assert(verificationKey instanceof Uint8Array && verificationKey.byteLength === 32);
  assert(typeof control?.state === 'function' && typeof clock === 'function');
  assert(Number.isSafeInteger(ttlMs) && ttlMs > 0 && ttlMs <= 120_000);
  const key = createSecretKey(verificationKey);
  return async function issueReceipt({ transactionId, baseGeneration, affected }) {
    const id = signedFenceEventId(databaseId, transactionId);
    const paths = sortedPaths(affected);
    assert(Number.isSafeInteger(baseGeneration) && baseGeneration >= 0);
    const state = await control.state();
    assert(state?.pending?.id === id && state.generation === baseGeneration && state.pending.baseGeneration === baseGeneration,
      'The Worker has no confirmed fence for this transaction and generation');
    assert.deepEqual(sortedPaths(state.pending.affected), paths, 'The Worker fence has different route coverage');
    // The Worker fences exact versioned aliases. The database authorizes
    // canonical ownership paths after the complete Worker match above.
    const canonical = paths.filter(path => !path.includes('?'));
    assert(canonical.length > 0, 'The publication receipt requires canonical route coverage');
    const issuedAtMs = clock();
    const expiresAtMs = issuedAtMs + ttlMs;
    assert(Number.isSafeInteger(issuedAtMs) && issuedAtMs > 0 && Number.isSafeInteger(expiresAtMs));
    const payload = JSON.stringify({ version: 1, databaseId, keyId, transactionId, eventId: id,
      baseGeneration, affected: canonical, issuedAtMs, expiresAtMs });
    assert(Buffer.byteLength(payload) <= 65536, 'The publication receipt exceeded its size limit');
    const signature = createHmac('sha256', key).update(payload, 'utf8').digest('hex');
    return { id, payload, signature };
  };
}
