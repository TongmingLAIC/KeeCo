import { AsyncLocalStorage } from 'node:async_hooks';
import type { Pool, PoolClient } from 'pg';

const contexts = new AsyncLocalStorage<
  ReadonlyMap<Pool, { client: PoolClient; active: boolean; failed: boolean; failure?: unknown }>
>();

type PgCommitCheck = (client: PoolClient) => Promise<void>;
const commitChecks = new AsyncLocalStorage<readonly { pool: Pool; check: PgCommitCheck }[]>();
/** Per pool, the open transaction body whose commit also runs the checks installed inside it. */
const openBodies = new AsyncLocalStorage<
  ReadonlyMap<Pool, { active: boolean; joined: PgCommitCheck[] }>
>();

/** Detached engines occupy a connection without installing an ambient pgExecutor. */
export function pgHasOpenTransaction(pool: Pool): boolean {
  return openBodies.getStore()?.get(pool)?.active === true;
}

/**
 * `StorageEngine.withCommitCheck` for a host check written against the
 * client: every transaction on `pool` that `work` causes to commit runs
 * `check` on its client before COMMIT, whether `pgTransaction`, an engine
 * over `pool` or a caller of `checkPgCommit` commits it. Checks installed
 * either way share one list and run in installation order. Installed inside
 * a transaction on `pool` that is open, `check` also runs where it commits.
 */
export function withPgCommitCheck<T>(
  pool: Pool,
  check: PgCommitCheck,
  work: () => Promise<T>
): Promise<T> {
  const open = openBodies.getStore()?.get(pool);
  if (open?.active) open.joined.push(check);
  return commitChecks.run([...(commitChecks.getStore() ?? []), { pool, check }], work);
}

/** Runs the checks in force for `pool` on `client`, whose transaction the caller commits next. */
export function checkPgCommit(pool: Pool, client: PoolClient): Promise<void> {
  return runCommitChecks(pool, client, []);
}

async function runCommitChecks(
  pool: Pool,
  client: PoolClient,
  joined: readonly PgCommitCheck[]
): Promise<void> {
  const installed = commitChecks.getStore() ?? [];
  const own = [
    ...new Set([
      ...installed.filter((entry) => entry.pool === pool).map((entry) => entry.check),
      ...joined
    ])
  ];
  if (!own.length) return;
  // A transaction a check itself commits on this pool would otherwise run them again, without end.
  await commitChecks.run(
    installed.filter((entry) => entry.pool !== pool),
    async () => {
      for (const check of own) await check(client);
    }
  );
}

/**
 * Runs `work` as the body of a transaction on `pool` that the caller commits
 * on `client` next, then the commit checks in force for it, including those
 * installed inside `work`. A body that `failed` already runs none.
 */
export async function pgCommitBody<T>(
  pool: Pool,
  client: PoolClient,
  work: () => Promise<T>,
  failed: () => boolean = () => false
): Promise<T> {
  const open = { active: true, joined: [] as PgCommitCheck[] };
  try {
    const value = await openBodies.run(
      new Map([...(openBodies.getStore() ?? []), [pool, open]]),
      work
    );
    if (!failed()) await runCommitChecks(pool, client, open.joined);
    return value;
  } finally {
    open.active = false;
  }
}

/** Domain owners sharing one pool join the same transaction during atomic authority activation. */
export function pgExecutor(pool: Pool): Pool | PoolClient {
  const context = contexts.getStore()?.get(pool);
  if (context && !context.active) throw new Error('pg_transaction_closed');
  return context?.client ?? pool;
}

export function pgTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  return openTransaction(pool, 'BEGIN', work);
}

/** `pgTransaction` with every read of `work` from the state committed when its first one ran. */
export function pgSnapshot<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  return openTransaction(pool, 'BEGIN ISOLATION LEVEL REPEATABLE READ', work);
}

async function openTransaction<T>(
  pool: Pool,
  begin: string,
  work: (client: PoolClient) => Promise<T>
): Promise<T> {
  const inherited = contexts.getStore();
  const existing = inherited?.get(pool);
  if (existing) {
    if (!existing.active) throw new Error('pg_transaction_closed');
    try {
      return await work(existing.client);
    } catch (error) {
      existing.failed = true;
      existing.failure = error;
      throw error;
    }
  }
  const client = await pool.connect();
  const context: { client: PoolClient; active: boolean; failed: boolean; failure?: unknown } = {
    client,
    active: true,
    failed: false
  };
  try {
    await client.query(begin);
    const result = await contexts.run(new Map([...(inherited ?? []), [pool, context]]), () =>
      pgCommitBody(
        pool,
        client,
        () => work(client),
        () => context.failed
      )
    );
    if (context.failed) throw context.failure;
    context.active = false;
    await client.query('COMMIT');
    return result;
  } catch (error) {
    context.active = false;
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    context.active = false;
    client.release();
  }
}

// Only the resource named by the active dispatch may attest participation.
interface ResourceWriter {
  readonly runId: string;
  readonly callId: string;
  readonly attemptId: string;
  readonly writerFence: string;
}
const resourceCommits = new AsyncLocalStorage<{
  pool: Pool;
  capability: string;
  writer: ResourceWriter;
  joined: boolean;
}>();

export function pgResourceResult<T>(
  pool: Pool,
  capability: string,
  writer: ResourceWriter,
  work: () => Promise<T>
) {
  return pgTransaction(pool, () => {
    const commit = { pool, capability, writer, joined: false };
    return resourceCommits.run(commit, async () => {
      const result = await work();
      if (!commit.joined) throw new Error('resource_transaction_not_joined');
      return result;
    });
  });
}

/** Called inside pgResourceMutation after the locked dispatch row identifies an atomic write. */
export function requirePgResourceResult(): void {
  if (!resourceCommits.getStore()) throw new Error('resource_transaction_required');
}

export function pgResourceMutation<T>(
  pool: Pool,
  capability: string,
  writer: ResourceWriter | undefined,
  work: (client: PoolClient) => Promise<T>
) {
  const commit = resourceCommits.getStore();
  if (
    commit &&
    (commit.pool !== pool ||
      commit.capability !== capability ||
      commit.writer.runId !== writer?.runId ||
      commit.writer.callId !== writer.callId ||
      commit.writer.attemptId !== writer.attemptId ||
      commit.writer.writerFence !== writer.writerFence)
  )
    throw new Error('resource_transaction_mismatch');
  return pgTransaction(pool, async (client) => {
    const value = await work(client);
    if (commit) commit.joined = true;
    return value;
  });
}

const coordinated = new WeakMap<Pool, Map<string, Promise<unknown>>>();

/** Queue local contenders before borrowing a connection; database locks still
 * serialize different host processes. Waiting on the same advisory lock must
 * not consume the whole pool needed by the owner to finish its transaction. */
export function pgCoordinatedTransaction<T>(
  pool: Pool,
  key: string,
  work: (client: PoolClient) => Promise<T>,
  acquire: (client: PoolClient) => Promise<unknown> = (client) =>
    client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [key])
): Promise<T> {
  if (contexts.getStore()?.get(pool)?.active)
    return pgTransaction(pool, async (client) => {
      await acquire(client);
      return work(client);
    });
  let queue = coordinated.get(pool);
  if (!queue) coordinated.set(pool, (queue = new Map()));
  const previous = queue.get(key) ?? Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(() =>
      pgTransaction(pool, async (client) => {
        await acquire(client);
        return work(client);
      })
    );
  queue.set(key, current);
  void current
    .finally(() => {
      if (queue.get(key) === current) queue.delete(key);
    })
    .catch(() => undefined);
  return current;
}

/**
 * `pgCoordinatedTransaction` that runs `work` only when `tryAcquire` took
 * the key at once and no local contender holds or awaits it. Ending the
 * transaction it opened releases whatever a failed `tryAcquire` took.
 */
export function pgTryCoordinatedTransaction<T>(
  pool: Pool,
  key: string,
  work: (client: PoolClient) => Promise<T>,
  tryAcquire: (client: PoolClient) => Promise<boolean>
): Promise<{ held: true; value: T } | { held: false }> {
  const attempt = () =>
    pgTransaction(pool, async (client) =>
      (await tryAcquire(client))
        ? { held: true as const, value: await work(client) }
        : { held: false as const }
    );
  if (contexts.getStore()?.get(pool)?.active) return attempt();
  let queue = coordinated.get(pool);
  if (!queue) coordinated.set(pool, (queue = new Map()));
  if (queue.has(key)) return Promise.resolve({ held: false });
  const current = attempt();
  queue.set(key, current);
  void current
    .finally(() => {
      if (queue.get(key) === current) queue.delete(key);
    })
    .catch(() => undefined);
  return current;
}
