import assert from 'node:assert/strict';
import { captureFencedPublication, acknowledgeFencedPublication } from './fenced-publication-capture.mjs';
import { publicationPrismaDriver } from './publication-prisma-driver.mjs';
import { createPublicationReceiptSigner, signedFenceEventId } from './publication-signed-fence.mjs';
import { scopedPublicationController } from './scoped-publication-controller.mjs';

const eventPattern = /^qcs-xid-[1-9][0-9]{0,19}-[a-f0-9]{16}$/;

export function createPublicationApplication({ adapter, pool, control, databaseId, signingKeyId, signingKey,
  captureSnapshot, rebuild, schedule, logFailure, ready = async () => {} }) {
  for (const callback of [captureSnapshot, rebuild, schedule, logFailure, ready]) assert.equal(typeof callback, 'function');
  async function withConnection(action) {
    const client = await pool.connect();
    try {
      return await action(client);
    } finally {
      client.release();
    }
  }
  const controller = scopedPublicationController({
    control,
    eventId: transactionId => signedFenceEventId(databaseId, transactionId),
    authorize: createPublicationReceiptSigner({ databaseId, keyId: signingKeyId, verificationKey: signingKey, control }),
    verifyWriterOutcome: identity => withConnection(client => captureFencedPublication(client, identity, captureSnapshot)),
    rebuild,
    acknowledge: receipt => withConnection(client => acknowledgeFencedPublication(client, receipt)),
    drain: refresh,
  });
  const refreshing = new Map();
  function refresh(id) {
    let job = refreshing.get(id);
    if (!job) {
      job = Promise.resolve().then(() => controller.refresh(id)).finally(() => refreshing.delete(id));
      refreshing.set(id, job);
    }
    return job;
  }
  async function retryPending(id) {
    assert(id === undefined || eventPattern.test(id));
    const state = await control.state();
    const candidate = id ?? state.pending?.id;
    if (!eventPattern.test(candidate ?? '') || (state.pending?.id !== candidate && state.latest?.id !== candidate)) {
      return { status: 'idle' };
    }
    return refresh(candidate);
  }
  function refreshAfterTransaction({ id }) {
    // A committed CMS write stays committed if delivery cannot finish in this
    // request. The active Worker fence remains available to recovery.
    return schedule(async () => {
      try {
        await retryPending(id);
      } catch (error) {
        logFailure({ id, code: error?.code ?? error?.name });
      }
    });
  }
  return {
    adapter: publicationPrismaDriver(adapter, { async beforeCommit(change) {
      await ready();
      try {
        return await controller.fence(change);
      } catch (error) {
        // Begin can succeed before its HTTP response or receipt is lost.
        // The post-response task will recover only this request's exact ID.
        try {
          refreshAfterTransaction({ id: signedFenceEventId(databaseId, change.transactionId) });
        } catch (scheduleError) {
          logFailure({ code: scheduleError?.code ?? scheduleError?.name });
        }
        throw error;
      }
    }, afterCommit: refreshAfterTransaction,
      afterFailedCommit: refreshAfterTransaction, reportError: error => logFailure({ code: error?.code ?? error?.name }) }),
    refresh,
    retryPending,
  };
}
