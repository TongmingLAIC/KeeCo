import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';
import { withPgCommitCheck, type StorageEngine } from '@keeco/storage';

type Check = (client: PoolClient) => Promise<void>;
const checks = new AsyncLocalStorage<readonly { pool: Pool; check: Check }[]>();

/** A request can span several original Session transactions. Enlist its
 * authorization on each committing client without reserving a second connection. */
export function withSessionCommitPolicy<T>(pool: Pool, check: Check, work: () => Promise<T>) {
  return checks.run([...(checks.getStore() ?? []), { pool, check }], work);
}

/**
 * `engine` whose own commits run the request's session policy. The check is
 * installed per commit, never for the whole request, so other stores' writes
 * and work the request starts in the background are not held to it.
 */
export function sessionPolicyEngine(pool: Pool, engine: StorageEngine): StorageEngine {
  const policed = <T>(work: () => Promise<T>): Promise<T> =>
    checks.getStore()?.some((entry) => entry.pool === pool)
      ? withPgCommitCheck(pool, (client) => checkSessionCommitPolicy(pool, client), work)
      : work();
  return {
    ...engine,
    transaction: (statements) => policed(() => engine.transaction(statements)),
    transact: (work) => policed(() => engine.transact(work))
  };
}

export async function checkSessionCommitPolicy(pool: Pool, client: PoolClient) {
  for (const entry of checks.getStore() ?? []) {
    if (entry.pool === pool) await entry.check(client);
  }
}

export async function commitSessionTransaction(pool: Pool, client: PoolClient) {
  await checkSessionCommitPolicy(pool, client);
  await client.query('COMMIT');
}
