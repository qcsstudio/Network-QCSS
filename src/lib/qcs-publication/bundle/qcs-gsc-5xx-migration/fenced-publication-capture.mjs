import assert from 'node:assert/strict';

const eventId = /^qcs-xid-[0-9]{1,20}-[a-f0-9]{16}$/;
const transactionId = /^[0-9]{1,20}$/;

export async function captureFencedPublication(client, { id, transactionId: xid }, readSnapshot) {
  assert.match(id, eventId);
  assert.match(xid, transactionId);
  await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const { rows: [record] } = await client.query(`SELECT pg_xact_status($1::xid8) AS outcome,
      (SELECT fence_event FROM public."QcsPublicationChange" WHERE transaction_id = $1::xid8) AS fence_event`, [xid]);
    let snapshot;
    if (record.outcome === 'committed') {
      assert.equal(record.fence_event, id, 'The committed writer did not acknowledge the active publication fence');
      snapshot = await readSnapshot(client);
    }
    await client.query('COMMIT');
    return { outcome: record.outcome, transactionIds: record.outcome === 'committed' ? [xid] : [], snapshot };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

// Called after verifying the active Worker receipt for the exact event.
export async function acknowledgeFencedPublication(client, receipt) {
  assert.match(receipt.id, eventId);
  assert.match(receipt.manifestSha256, /^[a-f0-9]{64}$/);
  assert(Number.isSafeInteger(receipt.generation) && receipt.generation >= 1);
  await client.query('DELETE FROM public."QcsPublicationChange" WHERE fence_event = $1', [receipt.id]);
}
