// Prisma's PostgreSQL adapter starts a real transaction and exposes COMMIT as
// an executeRaw command. Its separate commit() call only releases the client.
const trackedTable = /"(?:SecurityAdvisory|SecurityAdvisoryRevision|AdvisorySource|ContentPost|ContentRevision|CcnaLesson|EditorialImage)"/;
const statement = sql => sql.trim().replace(/;$/, '').trimEnd().toUpperCase();
const query = sql => ({ sql, args: [], argTypes: [] });
const textArgument = { scalarType: 'string', dbType: 'text', arity: 'scalar' };

function publicationWrite(sql) {
  // Raw SQL outside the supported Prisma-generated form is still guarded by
  // the deferred database trigger. It cannot silently bypass the integration.
  return /\b(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE)\b/i.test(sql) && trackedTable.test(sql);
}

function withOverrides(target, overrides) {
  return new Proxy(target, {
    get(instance, property) {
      if (Object.hasOwn(overrides, property)) return overrides[property];
      const value = Reflect.get(instance, property, instance);
      return typeof value === 'function' ? value.bind(instance) : value;
    },
  });
}

export function publicationPrismaDriver(factory, { beforeCommit, afterCommit, afterFailedCommit, reportError }) {
  if (![beforeCommit, afterCommit, afterFailedCommit, reportError].every(callback => typeof callback === 'function')) {
    throw new TypeError('The publication adapter requires fence, refresh, recovery and diagnostic callbacks');
  }
  function notify(callback, receipt) {
    if (!receipt) return;
    try {
      Promise.resolve(callback(receipt)).catch(reportError);
    } catch (error) {
      reportError(error);
    }
  }
  function guardedTransaction(transaction) {
    if (transaction.options.usePhantomQuery) throw new Error('Publication guard requires a real PostgreSQL COMMIT command');
    let possibleChange = false;
    let rolledBack = false;
    let committed = false;
    let receipt;
    return withOverrides(transaction, {
      async queryRaw(input) {
        possibleChange ||= publicationWrite(input.sql);
        return transaction.queryRaw(input);
      },
      async executeRaw(input) {
        const command = statement(input.sql);
        if (command === 'ROLLBACK') {
          if (rolledBack) return 0;
          const count = await transaction.executeRaw(input);
          rolledBack = true;
          return count;
        }
        if (command !== 'COMMIT') {
          possibleChange ||= publicationWrite(input.sql);
          return transaction.executeRaw(input);
        }
        try {
          if (possibleChange) {
            const result = await transaction.queryRaw(query(`SELECT impacts, targets, pg_current_xact_id_if_assigned()::text,
              public.qcs_required_publication_routes(impacts, targets) AS affected
              FROM public.qcs_current_publication_change()`));
            const [row] = result.rows;
            if (row?.[3]?.length) {
              receipt = await beforeCommit({ impacts: row[0], targets: row[1], transactionId: row[2], affected: row[3] });
              if (!/^[A-Za-z0-9_-]{8,96}$/.test(receipt?.id)) throw new Error('Invalid publication fence receipt');
              if (receipt.payload && receipt.signature) {
                await transaction.queryRaw({ sql: 'SELECT public.qcs_attach_publication_receipt($1, $2)',
                  args: [receipt.payload, receipt.signature], argTypes: [textArgument, textArgument] });
              } else {
                await transaction.queryRaw({ sql: "SELECT set_config('qcs.publication_event_id', $1, true)",
                  args: [receipt.id], argTypes: [textArgument] });
              }
            }
          }
          const count = await transaction.executeRaw(input);
          committed = true;
          return count;
        } catch (error) {
          try {
            await transaction.executeRaw(query('ROLLBACK'));
            rolledBack = true;
          } catch (rollbackError) {
            reportError(rollbackError);
          }
          notify(afterFailedCommit, receipt);
          throw error;
        }
      },
      async commit() {
        if (!committed && !rolledBack) {
          try {
            await transaction.executeRaw(query('ROLLBACK'));
          } finally {
            await transaction.rollback();
          }
          throw new Error('PostgreSQL released the publication transaction before COMMIT');
        }
        if (committed) {
          try {
            return await transaction.commit();
          } finally {
            notify(afterCommit, receipt);
          }
        }
        return transaction.rollback();
      },
    });
  }
  return withOverrides(factory, {
    async connect() {
      const adapter = await factory.connect();
      async function execute(method, input) {
        if (!publicationWrite(input.sql)) return adapter[method](input);
        const transaction = guardedTransaction(await adapter.startTransaction());
        let result;
        try {
          result = await transaction[method](input);
          await transaction.executeRaw(query('COMMIT'));
        } catch (error) {
          try {
            await transaction.executeRaw(query('ROLLBACK'));
          } finally {
            await transaction.rollback();
          }
          throw error;
        }
        await transaction.commit();
        return result;
      }
      return withOverrides(adapter, {
        queryRaw: input => execute('queryRaw', input),
        executeRaw: input => execute('executeRaw', input),
        async startTransaction(isolationLevel) {
          return guardedTransaction(await adapter.startTransaction(isolationLevel));
        },
      });
    },
  });
}
