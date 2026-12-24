import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import {
  dataApplicationAccess,
  dataApplicationDatabase,
  withDataApplicationPolicy
} from '../packages/plugins/dist/modules/data/host/data-application-policy.js';

const cleanups: (() => Promise<unknown>)[] = [];
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-data-policy-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  cleanups.push(() => db.close());
  await db.query('CREATE TABLE isolated_policy (owner TEXT, capability TEXT, enabled INTEGER)');
  await db.query("INSERT INTO isolated_policy VALUES ('owner', 'data.read', 1)");
  await db.query('CREATE TABLE isolated_results (value TEXT)');
  const policy = {
    async withApplicationPolicy<T>(owner: unknown, capability: string, task: () => Promise<T>) {
      return db.withCommitGuard(
        [
          {
            sql: 'SELECT 1 FROM isolated_policy WHERE owner=? AND capability=? AND enabled=1',
            params: [String(owner), capability],
            expectRows: 1
          }
        ],
        task
      );
    }
  };
  const set = (enabled: boolean) =>
    db.query('UPDATE isolated_policy SET enabled=?', [enabled ? 1 : 0]);
  return { db, policy, set, root };
}

it('keeps a data read interval in one application admission while every SQL remains fenced', async () => {
  const w = await world();
  let admissions = 0;
  const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read', async (task) => {
    admissions++;
    return task();
  });
  await access.withAccess(async () => {
    await access.database.query("INSERT INTO isolated_results VALUES ('first')");
    await access.database.transaction([{ sql: "INSERT INTO isolated_results VALUES ('second')" }]);
    expect((await access.database.query('SELECT * FROM isolated_results')).rows).toHaveLength(2);
  });
  expect(admissions).toBe(1);
  await w.set(false);
  await expect(access.database.query('SELECT * FROM isolated_results')).rejects.toThrow(
    'sqlite_compare_and_swap_failed'
  );
  expect(admissions).toBe(2);
});

it.each(['query', 'transaction', 'cached'] as const)(
  'refuses %s after revocation inside the original live access interval',
  async (operation) => {
    const w = await world();
    const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read');
    const ready = deferred();
    const resume = deferred();
    const pending = access.withAccess(async () => {
      await access.database.query('SELECT * FROM isolated_results');
      ready.resolve();
      await resume.promise;
      if (operation === 'query')
        await access.database.query("INSERT INTO isolated_results VALUES ('denied')");
      if (operation === 'transaction')
        await access.database.transaction([
          { sql: "INSERT INTO isolated_results VALUES ('denied')" }
        ]);
      return 'private cached content';
    });
    const refused = expect(pending).rejects.toThrow('sqlite_compare_and_swap_failed');
    await ready.promise;
    await w.set(false);
    resume.resolve();
    await refused;
    expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
    await w.db.query("INSERT INTO isolated_results VALUES ('usage settled')");
    await w.set(true);
    expect((await access.database.query('SELECT * FROM isolated_results')).rows).toEqual([
      { value: 'usage settled' }
    ]);
  }
);

it('rechecks the live owner before a storage operation in an already admitted interval', async () => {
  const w = await world();
  let live = true;
  const access = dataApplicationAccess(
    w.policy,
    w.db,
    'owner',
    'data.read',
    (task) => task(),
    async () => {
      if (!live) throw new Error('owner_unavailable');
    }
  );
  await expect(
    access.withAccess(async () => {
      await access.database.query('SELECT * FROM isolated_results');
      live = false;
      await access.database.query("INSERT INTO isolated_results VALUES ('denied')");
    })
  ).rejects.toThrow('owner_unavailable');
  expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
});

it.each(['query', 'access'] as const)(
  'refuses detached %s after the original interval closes',
  async (operation) => {
    const w = await world();
    const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read');
    const resume = deferred();
    let late!: Promise<unknown>;
    await access.withAccess(async () => {
      late = resume.promise.then(() =>
        operation === 'query'
          ? access.database.query("INSERT INTO isolated_results VALUES ('late')")
          : access.withAccess(() =>
              access.database.query("INSERT INTO isolated_results VALUES ('late')")
            )
      );
    });
    const refused = expect(late).rejects.toThrow('data_application_access_expired');
    resume.resolve();
    await refused;
    expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
    await access.database.query("INSERT INTO isolated_results VALUES ('new interval')");
  }
);

it('refuses a detached write whose live-owner check finishes after its interval closes', async () => {
  const w = await world();
  const resume = deferred();
  const ready = deferred();
  const access = dataApplicationAccess(
    w.policy,
    w.db,
    'owner',
    'data.read',
    (task) => task(),
    async () => {
      ready.resolve();
      await resume.promise;
    }
  );
  let late!: Promise<unknown>;
  await access.withAccess(async () => {
    late = access.database.query("INSERT INTO isolated_results VALUES ('late')");
    await ready.promise;
  });
  const refused = expect(late).rejects.toThrow('data_application_access_expired');
  resume.resolve();
  await refused;
  expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
});

it('does not reopen a child interval whose owner check finishes after its original parent closes', async () => {
  const w = await world();
  const resume = deferred();
  const ready = deferred();
  const access = dataApplicationAccess(
    w.policy,
    w.db,
    'owner',
    'data.read',
    (task) => task(),
    async () => {
      ready.resolve();
      await resume.promise;
    }
  );
  let late!: Promise<unknown>;
  await access.withAccess(async () => {
    late = access.withAccess(() =>
      access.database.query("INSERT INTO isolated_results VALUES ('late')")
    );
    await ready.promise;
  });
  const refused = expect(late).rejects.toThrow('data_application_access_expired');
  resume.resolve();
  await refused;
  expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
});

it('inherits only the original live admission across nested data reads and still checks revocation', async () => {
  const w = await world();
  let admissions = 0;
  const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read', async (task) => {
    admissions++;
    return task();
  });
  await access.withAccess(() =>
    access.withAccess(() =>
      access.withAccess(async () => {
        await access.database.query("INSERT INTO isolated_results VALUES ('nested')");
      })
    )
  );
  expect(admissions).toBe(1);
  await w.set(false);
  await expect(access.withAccess(() => access.withAccess(async () => 'cached'))).rejects.toThrow(
    'sqlite_compare_and_swap_failed'
  );
  expect(admissions).toBe(2);
  await w.set(true);
  expect(await access.withAccess(() => access.withAccess(async () => 'restored'))).toBe('restored');
  expect(admissions).toBe(3);
});

it.each(['cached', 'query'] as const)(
  'refuses a live child %s after its parent closes',
  async (operation) => {
    const w = await world();
    const resume = deferred();
    const ready = deferred();
    const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read');
    let late!: Promise<unknown>;
    await access.withAccess(async () => {
      late = access.withAccess(async () => {
        ready.resolve();
        await resume.promise;
        if (operation === 'query')
          await access.database.query("INSERT INTO isolated_results VALUES ('late')");
        return 'cached';
      });
      await ready.promise;
    });
    const refused = expect(late).rejects.toThrow();
    resume.resolve();
    await refused;
    expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
  }
);

it('closes a nested interval independently while its original parent remains usable', async () => {
  const w = await world();
  const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read');
  const resume = deferred();
  let late!: Promise<unknown>;
  await access.withAccess(async () => {
    await access.withAccess(async () => {
      late = resume.promise.then(() =>
        access.database.query("INSERT INTO isolated_results VALUES ('late')")
      );
    });
    const refused = expect(late).rejects.toThrow('data_application_access_expired');
    resume.resolve();
    await refused;
    await access.database.query("INSERT INTO isolated_results VALUES ('parent')");
  });
  expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([{ value: 'parent' }]);
});

it.each([
  ['parent', 'query'],
  ['parent', 'transaction'],
  ['child', 'query'],
  ['child', 'transaction']
] as const)(
  'refuses original owner %s-scope %s writes after closure before persistence',
  async (closed, operation) => {
    const w = await world();
    const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read');
    const ready = deferred();
    const resume = deferred();
    let late!: Promise<unknown>;
    const write = async () => {
      if (operation === 'query') await w.db.query("INSERT INTO isolated_results VALUES ('late')");
      else await w.db.transaction([{ sql: "INSERT INTO isolated_results VALUES ('late')" }]);
    };
    if (closed === 'parent') {
      await access.withAccess(async () => {
        late = access.withAccess(async () => {
          ready.resolve();
          await resume.promise;
          await write();
        });
        await ready.promise;
      });
      const refused = expect(late).rejects.toThrow();
      resume.resolve();
      await refused;
    } else {
      await access.withAccess(async () => {
        await access.withAccess(async () => {
          late = resume.promise.then(write);
        });
        const refused = expect(late).rejects.toThrow();
        resume.resolve();
        await refused;
        await w.db.query("INSERT INTO isolated_results VALUES ('parent')");
      });
    }
    expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual(
      closed === 'child' ? [{ value: 'parent' }] : []
    );
    await access.withAccess(() => w.db.query("INSERT INTO isolated_results VALUES ('new')"));
  }
);

it.each(['cached', 'query'] as const)(
  'retains the original application SQL predicate for a nested %s result',
  async (operation) => {
    const w = await world();
    await w.db.query('CREATE TABLE isolated_application (available INTEGER)');
    await w.db.query('INSERT INTO isolated_application VALUES (1)');
    const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read', (task) =>
      w.db.withCommitGuard(
        [{ sql: 'SELECT 1 FROM isolated_application WHERE available=1', expectRows: 1 }],
        task
      )
    );
    const ready = deferred();
    const resume = deferred();
    const pending = access.withAccess(() =>
      access.withAccess(async () => {
        await access.database.query('SELECT * FROM isolated_results');
        ready.resolve();
        await resume.promise;
        if (operation === 'query')
          await access.database.query("INSERT INTO isolated_results VALUES ('denied')");
        return 'cached content';
      })
    );
    const refused = expect(pending).rejects.toThrow('sqlite_compare_and_swap_failed');
    await ready.promise;
    await w.db.query('UPDATE isolated_application SET available=0');
    resume.resolve();
    await refused;
    expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
    await w.db.query('UPDATE isolated_application SET available=1');
    expect(await access.withAccess(() => access.withAccess(async () => 'restored'))).toBe(
      'restored'
    );
  }
);

it.each(['before', 'after'] as const)(
  'rechecks the original owner %s a nested cached read',
  async (phase) => {
    const w = await world();
    let live = true;
    const access = dataApplicationAccess(
      w.policy,
      w.db,
      'owner',
      'data.read',
      (task) => task(),
      async () => {
        if (!live) throw new Error('owner_unavailable');
      }
    );
    await expect(
      access.withAccess(async () => {
        if (phase === 'before') live = false;
        return access.withAccess(async () => {
          live = false;
          return 'private cached content';
        });
      })
    ).rejects.toThrow('owner_unavailable');
    live = true;
    expect(await access.withAccess(() => access.withAccess(async () => 'restored'))).toBe(
      'restored'
    );
  }
);

it.each([
  ['other-owner', 'data.read'],
  ['owner', 'data.query']
] as const)('does not reuse the live interval for %s/%s', async (owner, capability) => {
  const w = await world();
  const access = dataApplicationAccess(w.policy, w.db, 'owner', 'data.read');
  const other = dataApplicationAccess(w.policy, w.db, owner, capability);
  await expect(
    access.withAccess(() => other.database.query("INSERT INTO isolated_results VALUES ('denied')"))
  ).rejects.toThrow('sqlite_compare_and_swap_failed');
  expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
});

it('does not disclose a cached data result after revocation during an awaited read', async () => {
  const w = await world();
  let release!: () => void;
  let arrived!: () => void;
  const ready = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pending = withDataApplicationPolicy(w.policy, w.db, 'owner', 'data.read', async () => {
    const value = 'private cached content';
    arrived();
    await resume;
    return value;
  });
  const refused = expect(pending).rejects.toThrow('sqlite_compare_and_swap_failed');
  await ready;
  await w.set(false);
  release();
  await refused;
  await w.set(true);
  expect(
    await withDataApplicationPolicy(w.policy, w.db, 'owner', 'data.read', async () => 'restored')
  ).toBe('restored');
});

it('keeps the application predicate active through the final data write', async () => {
  const w = await world();
  await w.set(false);
  await expect(
    withDataApplicationPolicy(w.policy, w.db, 'owner', 'data.read', async () => {
      await w.db.query("INSERT INTO isolated_results VALUES ('denied')");
    })
  ).rejects.toThrow('sqlite_compare_and_swap_failed');
  expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([]);
  await w.set(true);
  await withDataApplicationPolicy(w.policy, w.db, 'owner', 'data.read', async () => {
    await w.db.query("INSERT INTO isolated_results VALUES ('allowed')");
  });
  expect((await w.db.query('SELECT * FROM isolated_results')).rows).toEqual([{ value: 'allowed' }]);
});

it('fences data storage without imposing revoked content permission on accounting', async () => {
  const w = await world();
  const data = dataApplicationDatabase(w.policy, w.db, 'owner', 'data.read');
  await data.query("INSERT INTO isolated_results VALUES ('before revoke')");
  await w.set(false);
  await expect(
    data.transaction([{ sql: "INSERT INTO isolated_results VALUES ('denied')" }])
  ).rejects.toThrow('sqlite_compare_and_swap_failed');
  await w.db.query("INSERT INTO isolated_results VALUES ('usage settled')");
  await expect(data.query('SELECT * FROM isolated_results')).rejects.toThrow(
    'sqlite_compare_and_swap_failed'
  );
  await w.set(true);
  expect((await data.query('SELECT * FROM isolated_results')).rows).toEqual([
    { value: 'before revoke' },
    { value: 'usage settled' }
  ]);
});

it.each(['staging', 'committed'])(
  'refuses original artifact publication after data revocation at %s and does not promote it on recovery',
  async (stage) => {
    const w = await world();
    const metadata = await openSqliteArtifactMetaStore(w.db);
    let release!: () => void;
    let arrived!: () => void;
    const staged = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    class PausedBlobs extends FsBlobStore {
      override async commit(id: string, digest: string) {
        const result = await super.commit(id, digest);
        if (stage === 'committed') {
          arrived();
          await resume;
        }
        return result;
      }
    }
    let now = new Date();
    const artifacts = new ArtifactService(
      metadata,
      new PausedBlobs(join(w.root, 'objects')),
      () => now
    );
    const pending = withDataApplicationPolicy(w.policy, w.db, 'owner', 'data.read', () =>
      artifacts.put({
        tenantId: 'owner',
        createdBy: 'owner',
        name: 'data-export.json',
        mediaType: 'application/json',
        recoveryPolicy: 'retire-on-interruption',
        content: (async function* () {
          yield Buffer.from('{"private":true}');
          if (stage === 'staging') {
            arrived();
            await resume;
          }
        })()
      })
    );
    const refused = expect(pending).rejects.toThrow('sqlite_compare_and_swap_failed');
    await staged;
    await w.set(false);
    release();
    await refused;
    expect((await w.db.query("SELECT id FROM artifacts WHERE status='available'")).rows).toEqual(
      []
    );
    now = new Date(now.getTime() + 16 * 60_000);
    expect((await artifacts.reconcile()).promoted).toBe(0);
    expect((await w.db.query("SELECT id FROM artifacts WHERE status='available'")).rows).toEqual(
      []
    );
    await w.set(true);
    const restored = await withDataApplicationPolicy(w.policy, w.db, 'owner', 'data.read', () =>
      artifacts.put({
        tenantId: 'owner',
        createdBy: 'owner',
        name: 'data-export.json',
        mediaType: 'application/json',
        content: (async function* () {
          yield Buffer.from('{"private":true}');
        })()
      })
    );
    expect(restored.record.status).toBe('available');
  }
);
