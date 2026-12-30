import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';

const count = (rows: number) =>
  `WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<${rows}) SELECT sum(x) FROM n`;

it('keeps CPU-heavy SQLite work off the event loop and rejects excess queued work', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-sqlite-queue-'));
  const db = await SqliteDatabase.open(join(directory, 'authority.db'));
  try {
    let finished = false;
    const busy = db
      .query(
        'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<3000000) SELECT sum(x) FROM n'
      )
      .finally(() => {
        finished = true;
      });
    const queued = Array.from({ length: 128 }, () => db.query('SELECT 1'));
    const settled = Promise.allSettled(queued);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finished).toBe(false);
    await busy;
    expect(
      (await settled).filter(
        (item) => item.status === 'rejected' && String(item.reason).includes('sqlite_queue_full')
      )
    ).toHaveLength(1);
    expect((await db.query('SELECT 2 AS alive')).rows[0]?.alive).toBe(2);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('recovers the OS owner lock and committed WAL after abrupt process death', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-sqlite-crash-'));
  const filename = join(directory, 'authority.db');
  let child: ChildProcess | undefined, db: SqliteDatabase | undefined;
  try {
    child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import {SqliteDatabase} from '@keeco/storage';
      const db=await SqliteDatabase.open(process.env.RESOURCE_TEST_DB);
      await db.query('CREATE TABLE facts (value TEXT PRIMARY KEY)');
      await db.query("INSERT INTO facts VALUES ('committed')");
      void db.transaction([{sql:"INSERT INTO facts VALUES ('uncommitted')"},{sql:'WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<100000000) SELECT sum(x) FROM n'}]);
      process.send('transaction-started');
    `
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, RESOURCE_TEST_DB: filename },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      }
    );
    await Promise.race([
      once(child, 'message'),
      once(child, 'exit').then(() => {
        throw new Error('child exited before transaction');
      })
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
    db = await SqliteDatabase.open(filename);
    expect((await db.query('SELECT value FROM facts')).rows).toEqual([{ value: 'committed' }]);
    expect((await db.query('PRAGMA integrity_check')).rows[0]?.integrity_check).toBe('ok');
  } finally {
    if (child?.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await db?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('serves later work after one request exceeds its deadline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-sqlite-deadline-'));
  const db = await SqliteDatabase.open(join(directory, 'authority.db'), { requestDeadlineMs: 150 });
  try {
    await db.query('CREATE TABLE facts (value TEXT PRIMARY KEY)');
    const token = await db.changeToken();
    const slow = db.query(count(6_000_000));
    const queued = db.query('SELECT 1');
    await expect(slow).rejects.toMatchObject({ code: 'sqlite_request_deadline' });
    await expect(queued).rejects.toMatchObject({ code: 'sqlite_request_deadline' });
    await Promise.all([
      db.query("INSERT INTO facts VALUES ('query')"),
      db.transact((tx) => tx.run([{ sql: "INSERT INTO facts VALUES ('transaction')", params: [] }]))
    ]);
    expect((await db.query('SELECT value FROM facts ORDER BY value')).rows).toEqual([
      { value: 'query' },
      { value: 'transaction' }
    ]);
    expect((await db.changeToken()).split(':')[0]).not.toBe(token.split(':')[0]);

    const interrupted = db.transact(async (tx) => {
      await tx.run([{ sql: "INSERT INTO facts VALUES ('lost')", params: [] }]);
      await tx.run([{ sql: count(6_000_000), params: [] }]).catch(() => undefined);
      await tx.run([{ sql: "INSERT INTO facts VALUES ('late')", params: [] }]);
    });
    const waiting = db.query('SELECT count(*) AS total FROM facts');
    await expect(interrupted).rejects.toMatchObject({ code: 'sqlite_transaction_ended' });
    expect((await waiting).rows).toEqual([{ total: 2 }]);
    const closing = db.query(count(6_000_000));
    await expect(closing).rejects.toMatchObject({ code: 'sqlite_request_deadline' });
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('does not count the time a request waits behind a migration', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-sqlite-behind-'));
  const db = await SqliteDatabase.open(join(directory, 'authority.db'), { requestDeadlineMs: 500 });
  try {
    let done = false;
    const migrating = db
      .migrate('facts', 1, [{ sql: 'CREATE TABLE facts (value TEXT)' }, { sql: count(12_000_000) }])
      .finally(() => (done = true));
    for (let n = 0; !done; n++)
      expect((await db.query('SELECT ? AS n', [n])).rows).toEqual([{ n }]);
    await migrating;
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('gives a request its full deadline again after the host was suspended', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-sqlite-suspend-'));
  const db = await SqliteDatabase.open(join(directory, 'authority.db'), { requestDeadlineMs: 500 });
  try {
    const answer = db.query(count(1_500_000));
    await new Promise((resolve) => setImmediate(resolve));
    // Blocking the thread past the deadline expires the timer before the answer can be read.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
    expect((await answer).rows).toHaveLength(1);
  } finally {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('refuses work while the database cannot be reopened, then resumes without a restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-sqlite-reopen-'));
  const filename = join(directory, 'authority.db');
  const db = await SqliteDatabase.open(filename);
  const blocker = new DatabaseSync(`${filename}.owner`);
  const terminate = Worker.prototype.terminate;
  const failedOpen = Promise.withResolvers<number>();
  vi.spyOn(Worker.prototype, 'terminate')
    .mockImplementationOnce(async function (this: Worker) {
      const code = await terminate.call(this);
      if (blocker.isOpen) blocker.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
      return code;
    })
    .mockImplementationOnce(function (this: Worker) {
      const stopped = terminate.call(this);
      failedOpen.resolve(stopped);
      return stopped;
    });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  try {
    await db.query('CREATE TABLE facts (value TEXT PRIMARY KEY)');
    // Expire the request before the event loop can deliver the worker's reply.
    const pending = db.query('SELECT 1');
    vi.advanceTimersByTime(15_000);
    await expect(pending).rejects.toMatchObject({ code: 'sqlite_request_deadline' });
    const waiting = db.query('SELECT 1');
    waiting.catch(() => undefined);
    const write = db.transact((tx) => tx.run([{ sql: 'SELECT 1', params: [] }]));
    write.catch(() => undefined);
    // The second stop is the worker that could not take the owner lock.
    await failedOpen.promise;
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(waiting).rejects.toMatchObject({ code: 'sqlite_owner_locked' });
    await expect(write).rejects.toMatchObject({ code: 'sqlite_owner_locked' });
    await expect(db.query('SELECT 1')).rejects.toMatchObject({ code: 'sqlite_owner_locked' });

    blocker.close();
    await vi.waitFor(() => db.query("INSERT INTO facts VALUES ('later')"), { timeout: 10_000 });
    expect((await db.query('SELECT value FROM facts')).rows).toEqual([{ value: 'later' }]);
  } finally {
    if (blocker.isOpen) {
      blocker.close();
      // Release the recovery gate before restoring real timers on assertion failure.
      await vi.advanceTimersByTimeAsync(15_000);
    }
    vi.restoreAllMocks();
    vi.useRealTimers();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 20_000);

it('closes while the old connection will not stop, and leaves no connection behind', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-sqlite-stuck-'));
  const filename = join(directory, 'authority.db');
  const db = await SqliteDatabase.open(filename);
  let stop!: () => void;
  const stuck = new Promise<void>((resolve) => (stop = resolve));
  const terminate = Worker.prototype.terminate;
  const spy = vi.spyOn(Worker.prototype, 'terminate').mockImplementationOnce(async function (
    this: Worker
  ) {
    await stuck;
    return terminate.call(this);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  try {
    const slow = db.query(count(3_000_000));
    slow.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(15_000);
    const closing = db.close();
    await vi.advanceTimersByTimeAsync(15_000);
    await closing;
    await expect(db.query('SELECT 1')).rejects.toMatchObject({ code: 'sqlite_owner_closed' });
    vi.useRealTimers();
    stop();
    await spy.mock.results[0]!.value;
    const reopened = await SqliteDatabase.open(filename);
    expect((await reopened.query('SELECT 1 AS alive')).rows).toEqual([{ alive: 1 }]);
    await reopened.close();
  } finally {
    vi.useRealTimers();
    stop();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
