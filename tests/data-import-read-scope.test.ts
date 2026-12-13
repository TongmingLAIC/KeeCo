// Isolated SQLite/file IO and source-consumption boundaries, not model behavior.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { textDigest, type DataInvocation, type VersionRef } from '@keeco/plugins/data';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { openUnifiedDataStore } from './helpers/local-stores.js';

let root: string, db: SqliteDatabase;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-import-scope-'));
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  await ensureTestLocalOwner(db);
});
afterEach(async () => {
  await db?.close();
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function world(kind: 'document' | 'table' | 'graph' | 'structured') {
  const text =
    kind === 'structured'
      ? '[{"name":"one","count":1}]'
      : kind === 'graph'
        ? 'subject,relation,object\none,owns,two'
        : kind === 'table'
          ? 'name,count\none,1'
          : 'Original source text';
  const filename = join(root, kind === 'structured' ? 'source.json' : 'source.txt');
  await writeFile(filename, text);
  const controller = new AbortController();
  const inv: DataInvocation = {
    subjectId: newEntityId(),
    installationId: newEntityId(),
    operationId: newEntityId(),
    sessionId: newEntityId(),
    releaseDigest: textDigest('original application'),
    signal: controller.signal
  };
  const source: VersionRef = {
    resource: { kind: 'keeco', owner: 'import-fixture', entityId: newEntityId() },
    revision: '1',
    digest: textDigest(text),
    readMode: 'conditional'
  };
  let active = 0,
    intervals = 0,
    allowed = true;
  let afterRead: (() => Promise<void>) | undefined;
  const read = vi.fn(async () => {
    expect(active).toBe(1);
    if (!allowed) throw new Error('source_revoked');
    const bytes = await readFile(filename, 'utf8');
    await afterRead?.();
    return bytes;
  });
  const store = await openUnifiedDataStore(
    db,
    { read },
    {},
    {
      authorize: async () => {
        if (!allowed) throw new Error('source_revoked');
      },
      withRead: async (_inv, task) => {
        intervals++;
        active++;
        try {
          if (!allowed) throw new Error('source_revoked');
          const value = await task();
          if (!allowed) throw new Error('source_revoked');
          return value;
        } finally {
          active--;
        }
      }
    }
  );
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    if (
      active &&
      args[0].some((statement) => /^(?:INSERT|UPDATE|DELETE)/i.test(statement.sql.trim()))
    )
      throw new Error('write_inside_source_read');
    return transaction(...args);
  });
  return {
    store,
    read,
    inv,
    source,
    filename,
    text,
    controller,
    intervals: () => intervals,
    active: () => active,
    revoke: () => {
      allowed = false;
    },
    afterRead: (callback: () => Promise<void>) => {
      afterRead = callback;
    },
    import: () =>
      kind === 'structured'
        ? store.storeStructured(inv, source, 'source.json', null)
        : store.store(inv, source, kind, null, 'source')
  };
}

it.each(['document', 'table', 'graph', 'structured'] as const)(
  'imports %s with both original reads in one interval and publishes outside it',
  async (kind) => {
    const w = await world(kind);
    const result = await w.import();
    expect(w.read).toHaveBeenCalledTimes(2);
    expect(w.intervals()).toBe(1);
    expect(w.active()).toBe(0);
    expect((await w.store.list(w.inv, [result.generationId]))[0]).toMatchObject({
      id: result.generationId,
      text: w.text,
      source: w.source
    });
  }
);

it.each(['document', 'table', 'graph', 'structured'] as const)(
  'refuses %s source edits between the two original reads without publishing a partial generation',
  async (kind) => {
    const w = await world(kind);
    w.afterRead(async () => {
      if (w.read.mock.calls.length === 1) await writeFile(w.filename, 'Changed after observation');
    });
    await expect(w.import()).rejects.toThrow('data_source_changed');
    expect(w.read).toHaveBeenCalledTimes(2);
    expect((await db.query('SELECT * FROM data_generations')).rows).toEqual([]);
  }
);

it.each(['document', 'structured'] as const)(
  'rejects %s revocation after the final source read',
  async (kind) => {
    const w = await world(kind);
    w.afterRead(async () => {
      if (w.read.mock.calls.length === 2) w.revoke();
    });
    await expect(w.import()).rejects.toThrow('source_revoked');
    expect((await db.query('SELECT * FROM data_generations')).rows).toEqual([]);
  }
);

it.each(['document', 'structured'] as const)(
  'rejects %s cancellation after the final source read',
  async (kind) => {
    const w = await world(kind);
    w.afterRead(async () => {
      if (w.read.mock.calls.length === 2) w.controller.abort(new Error('import_cancelled'));
    });
    await expect(w.import()).rejects.toThrow('import_cancelled');
    expect((await db.query('SELECT * FROM data_generations')).rows).toEqual([]);
  }
);

it('keeps a model callback and its settlement writes between separate source intervals', async () => {
  const w = await world('document');
  await db.query('CREATE TABLE protocol_settlement (count INTEGER)');
  // A deterministic adapter verifies scheduling/SQL boundaries only, not embedding behavior.
  w.store.models.embed = async () => {
    expect(w.active()).toBe(0);
    await db.transaction([{ sql: 'INSERT INTO protocol_settlement VALUES (1)' }]);
    return [1];
  };
  await w.import();
  expect(w.intervals()).toBe(2);
  expect(w.read).toHaveBeenCalledTimes(2);
  expect((await db.query('SELECT * FROM protocol_settlement')).rows).toEqual([{ count: 1 }]);
});

it('keeps model-path source revalidation after a callback edits the original file', async () => {
  const w = await world('document');
  w.store.models.embed = async () => {
    expect(w.active()).toBe(0);
    await writeFile(w.filename, 'Changed during callback');
    return [1];
  };
  await expect(w.import()).rejects.toThrow('data_source_changed');
  expect(w.intervals()).toBe(2);
  expect((await db.query('SELECT * FROM data_generations')).rows).toEqual([]);
});
