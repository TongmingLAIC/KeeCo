// Actual isolated SQLite and filesystem observations; no model calls.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  DataPublications,
  textDigest,
  syncDataDirectory,
  type DataInvocation,
  type VersionRef,
  type DataDirectoryPort
} from '@keeco/plugins/data';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import * as dataDomain from '@keeco/plugins/data';
import { AsyncResource } from 'node:async_hooks';
import { openUnifiedDataStore, openDataPublications } from './helpers/local-stores.js';
import { applyDataSchema } from '@keeco/local-schema';

let root: string, db: SqliteDatabase;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-directory-observation-'));
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  await ensureTestLocalOwner(db);
  await mkdir(join(root, 'selected'));
});
afterEach(async () => {
  await db?.close();
  await rm(root, { recursive: true, force: true });
});

async function observe(recursive: boolean, change: () => Promise<void>, dryRun = true) {
  const invocation: DataInvocation = {
    subjectId: newEntityId(),
    installationId: newEntityId(),
    operationId: newEntityId(),
    sessionId: newEntityId(),
    releaseDigest: 'sha256:' + 'c'.repeat(64),
    signal: new AbortController().signal
  };
  const projectId = newEntityId();
  const store = await openUnifiedDataStore(
    db,
    {
      read: async () => {
        throw new Error('unexpected_file_read');
      }
    },
    {},
    { authorize: async () => {} }
  );
  let targets = 0;
  const listed: string[] = [];
  const result = syncDataDirectory(
    db,
    store,
    {
      target: async () => {
        if (++targets === 2) await change();
        return { projectId };
      },
      list: async (path) => {
        listed.push(path);
        const entries = await readdir(join(root, path), { withFileTypes: true });
        if (listed.length % 2 === 0) entries.reverse();
        return {
          truncated: false,
          entries: entries.map((entry) => ({
            name: entry.name,
            kind: entry.isDirectory() ? 'directory' : 'file'
          }))
        };
      },
      read: async () => {
        throw new Error('unexpected_file_read');
      }
    },
    invocation,
    { projectPath: 'selected', recursive, dryRun }
  );
  return { result, listed };
}

it.each([false, true])(
  'rejects an empty directory added during observation (recursive=%s)',
  async (recursive) => {
    const { result } = await observe(recursive, () => mkdir(join(root, 'selected', 'new')));
    await expect(result).rejects.toThrow('data_directory_changed');
  }
);

it.each([false, true])(
  'rejects an empty directory removed during observation (recursive=%s)',
  async (recursive) => {
    await mkdir(join(root, 'selected', 'old'));
    const { result } = await observe(recursive, () =>
      rm(join(root, 'selected', 'old'), { recursive: true })
    );
    await expect(result).rejects.toThrow('data_directory_changed');
  }
);

it('keeps nonrecursive observation within the selected listing', async () => {
  await mkdir(join(root, 'selected', 'child'));
  const { result, listed } = await observe(false, () =>
    mkdir(join(root, 'selected', 'child', 'nested'))
  );
  await expect(result).resolves.toMatchObject({ dryRun: true, sourceCount: 0 });
  expect(listed).toEqual(['selected', 'selected']);
  expect((await db.query('SELECT * FROM data_directories')).rows).toEqual([]);
});

it('rejects a nested empty directory change before committing a recursive sync', async () => {
  await mkdir(join(root, 'selected', 'child'));
  const { result } = await observe(
    true,
    () => mkdir(join(root, 'selected', 'child', 'nested')),
    false
  );
  await expect(result).rejects.toThrow('data_directory_changed');
  expect((await db.query('SELECT * FROM data_directories')).rows).toEqual([]);
});

it('accepts unchanged empty directories when the provider returns a different listing order', async () => {
  await mkdir(join(root, 'selected', 'a'));
  await mkdir(join(root, 'selected', 'b'));
  const { result } = await observe(false, async () => {});
  await expect(result).resolves.toMatchObject({ dryRun: true, sourceCount: 0 });
});

async function directoryWorld(requireScope = false) {
  const inv: DataInvocation = {
    subjectId: newEntityId(),
    installationId: newEntityId(),
    operationId: newEntityId(),
    sessionId: newEntityId(),
    releaseDigest: textDigest('release'),
    signal: new AbortController().signal
  };
  const projectId = newEntityId(),
    fileId = newEntityId();
  const filename = join(root, 'selected', 'one.txt');
  await writeFile(filename, 'Original file');
  let reading = 0,
    allowed = true;
  const checkRead = () => {
    if (requireScope && !reading) throw new Error('directory_read_scope_missing');
    if (!allowed) throw new Error('directory_access_revoked');
  };
  const port: DataDirectoryPort = {
    assertInvocation: (request) => {
      if (request.subjectId !== inv.subjectId || request.sessionId !== inv.sessionId)
        throw new Error('data_project_source_scope_invalid');
      request.signal.throwIfAborted();
    },
    target: async () => {
      checkRead();
      return { projectId };
    },
    list: async (path) => {
      checkRead();
      const entries = await readdir(join(root, path), { withFileTypes: true });
      return {
        truncated: false,
        entries: entries.map((entry) => ({
          name: entry.name,
          kind: entry.isDirectory() ? 'directory' : 'file'
        }))
      };
    },
    read: async (path) => {
      checkRead();
      const text = await readFile(join(root, path), 'utf8');
      const source: VersionRef = {
        resource: { kind: 'keeco', owner: 'test-file', entityId: fileId },
        revision: textDigest(text),
        digest: textDigest(text),
        readMode: 'conditional'
      };
      return { name: path, text, source };
    }
  };
  const store = await openUnifiedDataStore(
    db,
    {
      read: async (_inv, source) => {
        const file = await port.read('selected/one.txt');
        if (file.source.digest !== source.digest) throw new Error('data_source_changed');
        return file.text;
      }
    },
    {},
    {
      authorize: async () => {
        if (!allowed) throw new Error('directory_access_revoked');
      },
      withRead: async (_inv, task) => {
        ++reading;
        try {
          return await task();
        } finally {
          --reading;
        }
      }
    }
  );
  await openDataPublications(db, store);
  await applyDataSchema(db);
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementation(async (...args) => {
    if (reading && args[0].some((s) => /^(?:INSERT|UPDATE|DELETE)/i.test(s.sql.trim())))
      throw new Error('directory_write_inside_read');
    return transaction(...args);
  });
  return {
    inv,
    port,
    store,
    filename,
    allow: (value: boolean) => {
      allowed = value;
    }
  };
}

it('selects original directory state and the full authorized listing without reading bytes or creating a build', async () => {
  const w = await directoryWorld();
  await syncDataDirectory(db, w.store, w.port, w.inv, {
    projectPath: 'selected',
    recursive: true,
    dryRun: false
  });
  await mkdir(join(root, 'selected', 'empty'));
  await writeFile(join(root, 'selected', 'ignored.bin'), 'ignored');
  const read = vi.spyOn(w.port, 'read');
  const builds = (await db.query('SELECT * FROM data_publication_builds')).rows;
  const selected = await dataDomain.selectDataDirectoryObservation(db, w.port, w.inv, {
    projectPath: 'selected',
    recursive: true
  });
  expect(selected.revision).toBe(1);
  expect(selected.previous.map((entry) => entry.path)).toEqual(['selected/one.txt']);
  expect(selected.listing.paths).toEqual(['selected/one.txt']);
  expect(selected.listing.directories).toEqual(['selected', 'selected/empty']);
  expect(selected.listing.skipped).toEqual(['selected/ignored.bin']);
  expect(read).not.toHaveBeenCalled();
  expect((await db.query('SELECT * FROM data_publication_builds')).rows).toEqual(builds);
  expect(Object.isFrozen(selected.previous[0]!.source.resource)).toBe(true);
  await selected.withRead(async () => {
    await db.query('SELECT 1');
  });
  w.allow(false);
  await expect(selected.withRead(async () => {})).rejects.toThrow('directory_access_revoked');
  w.allow(true);
  await selected.withRead(async () => {});
});

it('retains an absent prior directory observation and rejects its creation during consumption', async () => {
  const w = await directoryWorld();
  const selected = await dataDomain.selectDataDirectoryObservation(db, w.port, w.inv, {
    projectPath: 'selected'
  });
  expect(selected.revision).toBe(0);
  expect(selected.previous).toEqual([]);
  expect((await db.query('SELECT * FROM data_directories')).rows).toEqual([]);
  const outside = new AsyncResource('directory-observation-control');
  try {
    await expect(
      selected.withRead(async () => {
        await outside.runInAsyncScope(() =>
          syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected', dryRun: false })
        );
      })
    ).rejects.toThrow();
  } finally {
    outside.emitDestroy();
  }
});

it.each(['delete', 'revision', 'sources', 'listing'] as const)(
  'fences %s changes after the last directory consumer read',
  async (change) => {
    const w = await directoryWorld();
    await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected', dryRun: false });
    const selected = await dataDomain.selectDataDirectoryObservation(db, w.port, w.inv, {
      projectPath: 'selected'
    });
    const outside = new AsyncResource('directory-observation-control');
    try {
      await expect(
        selected.withRead(async () => {
          await db.query('SELECT 1');
          await outside.runInAsyncScope(async () => {
            if (change === 'listing') await mkdir(join(root, 'selected', 'late'));
            else
              await db.query(
                change === 'delete'
                  ? 'DELETE FROM data_directories'
                  : `UPDATE data_directories SET ${change}=?`,
                change === 'delete' ? [] : [change === 'revision' ? 99 : '[]']
              );
          });
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
    }
  }
);
it.each([true, false])(
  'consumes directory target, listing and original bytes in the owner read interval (dryRun=%s)',
  async (dryRun) => {
    const w = await directoryWorld(true);
    const result = await syncDataDirectory(db, w.store, w.port, w.inv, {
      projectPath: 'selected',
      dryRun
    });
    expect(result).toMatchObject({ dryRun, sourceCount: 1 });
    expect((await db.query('SELECT * FROM data_publication_heads')).rows).toEqual([]);
  }
);

it.each([
  'add-directory',
  'edit-file',
  'revoke',
  'cancel',
  'collection',
  'prior-delete',
  'prior-sources'
] as const)(
  'refuses %s during build freeze before committing the directory observation',
  async (change) => {
    const w = await directoryWorld();
    let request = { ...w.inv };
    const controller = new AbortController();
    request.signal = controller.signal;
    let restoreCollection: () => Promise<unknown> = async () => {};
    if (change === 'collection') {
      const collection = (await dataDomain.dataCollections(
        db,
        w.store.authority,
        w.inv,
        'data.collection.create',
        { name: 'Sync collection' }
      )) as { collectionId: string };
      request = { ...w.inv, collectionId: collection.collectionId };
      const row = (await db.query('SELECT * FROM data_collections')).rows[0]!;
      restoreCollection = () =>
        db.query(
          'INSERT INTO data_collections(id,owner_id,installation_id,name,created_at) VALUES(?,?,?,?,?)',
          [row.id!, row.owner_id!, row.installation_id!, row.name!, row.created_at!]
        );
    }
    if (change.startsWith('prior-'))
      await syncDataDirectory(db, w.store, w.port, request, {
        projectPath: 'selected',
        dryRun: false
      });
    const call = DataPublications.prototype.call;
    const outside = new AsyncResource('directory-freeze-control');
    const spy = vi.spyOn(DataPublications.prototype, 'call').mockImplementation(async function (
      this: DataPublications,
      ...args
    ) {
      const result = await call.apply(this, args);
      if (args[1] === 'data.build.freeze')
        await outside.runInAsyncScope(async () => {
          if (change === 'add-directory') await mkdir(join(root, 'selected', 'late'));
          else if (change === 'edit-file') await writeFile(w.filename, 'Changed during freeze');
          else if (change === 'revoke') w.allow(false);
          else if (change === 'cancel') {
            controller.abort(new Error('directory_cancelled'));
            request.signal = new AbortController().signal;
          } else if (change === 'collection') await db.query('DELETE FROM data_collections');
          else if (change === 'prior-delete') await db.query('DELETE FROM data_directories');
          else await db.query("UPDATE data_directories SET sources='[]'");
        });
      return result;
    });
    try {
      await expect(
        syncDataDirectory(db, w.store, w.port, request, { projectPath: 'selected', dryRun: false })
      ).rejects.toThrow();
      if (change !== 'prior-sources')
        expect((await db.query('SELECT * FROM data_directories')).rows).toEqual([]);
      else
        expect((await db.query('SELECT revision,sources FROM data_directories')).rows).toEqual([
          { revision: 1, sources: '[]' }
        ]);
      expect((await db.query('SELECT * FROM data_publication_heads')).rows).toEqual([]);
    } finally {
      spy.mockRestore();
      outside.emitDestroy();
    }
    w.allow(true);
    await restoreCollection();
    await expect(
      syncDataDirectory(db, w.store, w.port, request, { projectPath: 'selected', dryRun: false })
    ).resolves.toMatchObject({ state: 'frozen', originalResourcesDeleted: false });
    expect((await db.query('SELECT * FROM data_publication_heads')).rows).toEqual([]);
  }
);

it.each([false, true])(
  'rolls back changed directory metadata in the final SQL transaction (existing=%s)',
  async (existing) => {
    const w = await directoryWorld();
    const args = { projectPath: 'selected', dryRun: false };
    if (existing) await syncDataDirectory(db, w.store, w.port, w.inv, args);
    const before = (await db.query('SELECT * FROM data_directories')).rows;
    await db.query(
      `CREATE TRIGGER directory_final_change AFTER ${existing ? 'UPDATE' : 'INSERT'} ON data_directories BEGIN UPDATE data_directories SET sources='[]' WHERE owner_id=NEW.owner_id AND installation_id=NEW.installation_id AND scope_id=NEW.scope_id AND project_id=NEW.project_id AND path=NEW.path AND recursive=NEW.recursive; END`
    );
    await expect(syncDataDirectory(db, w.store, w.port, w.inv, args)).rejects.toThrow();
    expect((await db.query('SELECT * FROM data_directories')).rows).toEqual(before);
    await db.query('DROP TRIGGER directory_final_change');
    await expect(syncDataDirectory(db, w.store, w.port, w.inv, args)).resolves.toMatchObject({
      dryRun: false,
      state: 'frozen'
    });
    expect((await db.query('SELECT * FROM data_publication_heads')).rows).toEqual([]);
  }
);

it('commits a collection directory after its original observation read intervals end', async () => {
  const w = await directoryWorld();
  const collection = (await dataDomain.dataCollections(
    db,
    w.store.authority,
    w.inv,
    'data.collection.create',
    { name: 'Observed directory' }
  )) as { collectionId: string };
  const request = { ...w.inv, collectionId: collection.collectionId };
  const selected = await dataDomain.selectDataDirectoryObservation(db, w.port, request, {
    projectPath: 'selected'
  });
  w.store.authority.withRead = (_inv, task) => selected.withRead(task);
  await expect(
    syncDataDirectory(db, w.store, w.port, request, { projectPath: 'selected', dryRun: false })
  ).resolves.toMatchObject({ state: 'frozen' });
  expect((await db.query('SELECT revision FROM data_directories')).rows).toEqual([{ revision: 1 }]);
  await expect(selected.withRead(async () => {})).rejects.toThrow();
});

it('reads structured ingestion in the original interval and writes its document and tables after that interval', async () => {
  const w = await directoryWorld(true);
  await writeFile(w.filename, '[{"name":"Alpha"}]');
  const file = await w.store.authority.withRead!(w.inv, () => w.port.read('selected/one.txt'));
  const result = await w.store.storeStructured(w.inv, file.source, 'one.json', null);
  expect(result.tables).toHaveLength(1);
  expect((await w.store.catalog(w.inv)).map((entry) => entry.kind)).toEqual(
    expect.arrayContaining(['document', 'table'])
  );
});

it('requires the original host binding and collection before listing directory metadata', async () => {
  const w = await directoryWorld();
  const list = vi.spyOn(w.port, 'list');
  const unbound = { ...w.port };
  delete unbound.assertInvocation;
  await expect(dataDomain.selectDataDirectoryObservation(db, unbound, w.inv, {})).rejects.toThrow(
    'data_directory_scope_unavailable'
  );
  for (const field of ['subjectId', 'sessionId'] as const)
    await expect(
      dataDomain.selectDataDirectoryObservation(
        db,
        w.port,
        { ...w.inv, [field]: newEntityId() },
        {}
      )
    ).rejects.toThrow('data_project_source_scope_invalid');
  const collection = (await dataDomain.dataCollections(
    db,
    w.store.authority,
    w.inv,
    'data.collection.create',
    { name: 'Directory' }
  )) as { collectionId: string };
  await db.query('DELETE FROM data_collections');
  await expect(
    dataDomain.selectDataDirectoryObservation(
      db,
      w.port,
      { ...w.inv, collectionId: collection.collectionId },
      {}
    )
  ).rejects.toThrow();
  expect(list).not.toHaveBeenCalled();
});

it.each([
  'subjectId',
  'sessionId',
  'installationId',
  'operationId',
  'releaseDigest',
  'collectionId'
] as const)('retains the original directory %s scope', async (field) => {
  const w = await directoryWorld();
  const request = { ...w.inv };
  const selected = await dataDomain.selectDataDirectoryObservation(db, w.port, request, {
    projectPath: 'selected'
  });
  await expect(
    selected.withRead(async () => {
      request[field] = newEntityId();
    })
  ).rejects.toThrow('data_directory_scope_changed');
});

it('expires directory callback SQL before owner tail checks and keeps its original cancellation signal', async () => {
  const w = await directoryWorld();
  const controller = new AbortController();
  const request = { ...w.inv, signal: controller.signal };
  const selected = await dataDomain.selectDataDirectoryObservation(db, w.port, request, {
    projectPath: 'selected'
  });
  let returned = false,
    paused = false;
  let enter!: () => void,
    releaseTail!: () => void,
    releaseLate!: () => void,
    late!: Promise<unknown>;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const tailGate = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  const lateGate = new Promise<void>((resolve) => {
    releaseLate = resolve;
  });
  const target = w.port.target.bind(w.port);
  vi.spyOn(w.port, 'target').mockImplementation(async () => {
    if (returned && !paused) {
      paused = true;
      enter();
      await tailGate;
    }
    return target();
  });
  const pending = selected.withRead(async () => {
    late = lateGate.then(() => db.query('SELECT 1'));
    returned = true;
  });
  try {
    await entered;
    const rejected = expect(late).rejects.toThrow();
    releaseLate();
    await rejected;
  } finally {
    releaseTail();
    await pending;
  }
  controller.abort(new Error('directory cancelled'));
  request.signal = new AbortController().signal;
  await expect(async () => selected.withRead(async () => {})).rejects.toThrow(
    'directory cancelled'
  );
});

it.each([true, false])(
  'retains complete original directory facts after a successful sync (dryRun=%s)',
  async (dryRun) => {
    const w = await directoryWorld();
    await mkdir(join(root, 'selected', 'empty'));
    await writeFile(join(root, 'selected', 'ignored.bin'), 'ignored');
    const result = await syncDataDirectory(db, w.store, w.port, w.inv, {
      projectPath: 'selected',
      recursive: true,
      dryRun
    });
    const facts = dataDomain.dataDirectoryCompletion(result)!;
    expect(facts.before).toEqual({ revision: 0, sources: [] });
    expect(facts.listing.directories).toEqual(['selected', 'selected/empty']);
    expect(facts.listing.skipped).toEqual(['selected/ignored.bin']);
    expect(facts.files.map((f) => f.path)).toEqual(['selected/one.txt']);
    expect(Object.isFrozen(facts.files[0]!.source.resource)).toBe(true);
    expect(facts.after === null).toBe(dryRun);
    const selected = await dataDomain.selectDataDirectoryCompletion(
      db,
      w.port,
      w.inv,
      facts,
      'executing'
    );
    await selected.withRead(async () => {
      await db.query('SELECT 1');
    });
    w.allow(false);
    await expect(selected.withRead(async () => {})).rejects.toThrow('directory_access_revoked');
    w.allow(true);
    await selected.withRead(async () => {});
  }
);

it('retains a deletion and an empty source set without treating previous files as live read grants', async () => {
  const w = await directoryWorld();
  await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected', dryRun: false });
  await rm(w.filename);
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, {
    projectPath: 'selected',
    dryRun: false
  });
  const facts = dataDomain.dataDirectoryCompletion(result)!;
  expect(facts.before.revision).toBe(1);
  expect(facts.before.sources).toHaveLength(1);
  expect(facts.files).toEqual([]);
  expect(facts.after?.sources).toEqual([]);
  expect(result.changes.removed).toEqual(['selected/one.txt']);
  const read = vi.spyOn(w.port, 'read');
  const selected = await dataDomain.selectDataDirectoryCompletion(
    db,
    w.port,
    w.inv,
    facts,
    'recorded'
  );
  await selected.withRead(async () => {});
  expect(read).not.toHaveBeenCalled();
  expect(selected.catalog).toEqual([]);
});

it('uses original authenticated facts after a later sync rather than relabeling the current observation', async () => {
  const w = await directoryWorld();
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, {
    projectPath: 'selected',
    dryRun: false
  });
  const original = dataDomain.dataDirectoryCompletion(result)!;
  await writeFile(w.filename, 'Later contents');
  await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected', dryRun: false });
  await expect(
    dataDomain.selectDataDirectoryCompletion(db, w.port, w.inv, original, 'executing')
  ).rejects.toThrow();
  const retained = await dataDomain.selectDataDirectoryCompletion(
    db,
    w.port,
    w.inv,
    JSON.parse(JSON.stringify(original)),
    'recorded'
  );
  expect(retained.facts).toEqual(original);
  expect(retained.facts.after?.revision).toBe(1);
  await retained.withRead(async () => {});
  expect(Number((await db.query('SELECT revision FROM data_directories')).rows[0]!.revision)).toBe(
    2
  );
});

it('does not authenticate a copied or modified result as an original directory completion', async () => {
  const w = await directoryWorld();
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected' });
  expect(dataDomain.dataDirectoryCompletion(structuredClone(result))).toBeUndefined();
  result.sourceCount = 0;
  expect(() => dataDomain.dataDirectoryCompletion(result)).toThrow(
    'data_directory_completion_invalid'
  );
});

it.each(['revision', 'listing', 'bytes', 'collection', 'build'] as const)(
  'rejects completion %s changes after the last consumer read',
  async (change) => {
    const w = await directoryWorld();
    const collection = (await dataDomain.dataCollections(
      db,
      w.store.authority,
      w.inv,
      'data.collection.create',
      { name: 'Completion' }
    )) as { collectionId: string };
    const inv = { ...w.inv, collectionId: collection.collectionId };
    const result = await syncDataDirectory(db, w.store, w.port, inv, {
      projectPath: 'selected',
      dryRun: false
    });
    const facts = dataDomain.dataDirectoryCompletion(result)!;
    const selected = await dataDomain.selectDataDirectoryCompletion(
      db,
      w.port,
      inv,
      facts,
      'executing'
    );
    const outside = new AsyncResource('completion-change');
    try {
      await expect(
        selected.withRead(async () => {
          await db.query('SELECT 1');
          await outside.runInAsyncScope(async () => {
            if (change === 'revision')
              await db.query('UPDATE data_directories SET revision=revision+1');
            if (change === 'listing') await mkdir(join(root, 'selected', 'new-empty'));
            if (change === 'bytes') await writeFile(w.filename, 'Changed bytes');
            if (change === 'collection')
              await db.query('DELETE FROM data_collections WHERE id=?', [collection.collectionId]);
            if (change === 'build')
              await db.query('DELETE FROM data_publication_builds WHERE id=?', [
                facts.after!.buildId
              ]);
          });
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
    }
  }
);

it.each([
  'subjectId',
  'installationId',
  'operationId',
  'sessionId',
  'collectionId',
  'releaseDigest'
] as const)('retains completion original %s scope', async (field) => {
  const w = await directoryWorld();
  const inv = { ...w.inv };
  const result = await syncDataDirectory(db, w.store, w.port, inv, { projectPath: 'selected' });
  const selected = await dataDomain.selectDataDirectoryCompletion(
    db,
    w.port,
    inv,
    dataDomain.dataDirectoryCompletion(result),
    'recorded'
  );
  inv[field] = field === 'releaseDigest' ? textDigest('changed') : newEntityId();
  await expect(async () => selected.withRead(async () => {})).rejects.toThrow(
    'data_directory_scope_changed'
  );
});

it('retains the original completion signal and expires callback SQL before final host checks', async () => {
  const w = await directoryWorld();
  const controller = new AbortController();
  const inv = { ...w.inv, signal: controller.signal };
  const result = await syncDataDirectory(db, w.store, w.port, inv, { projectPath: 'selected' });
  const selected = await dataDomain.selectDataDirectoryCompletion(
    db,
    w.port,
    inv,
    dataDomain.dataDirectoryCompletion(result),
    'recorded'
  );
  let release!: () => void;
  const resume = new Promise<void>((resolve) => {
    release = resolve;
  });
  let late!: Promise<unknown>;
  let returned = false;
  const target = w.port.target.bind(w.port);
  vi.spyOn(w.port, 'target').mockImplementation(async () => {
    if (returned) {
      const refused = expect(late).rejects.toThrow('sqlite_lifecycle_revoked');
      release();
      await refused;
      returned = false;
    }
    return target();
  });
  await selected.withRead(async () => {
    late = resume.then(() => db.query('SELECT 1'));
    returned = true;
  });
  controller.abort(new Error('completion canceled'));
  inv.signal = new AbortController().signal;
  await expect(async () => selected.withRead(async () => {})).rejects.toThrow(
    'completion canceled'
  );
});

it('binds directory completion to the original executing call and closes it with the writer scope', async () => {
  const { createDataDirectoryCallCompletion } =
    await import('../packages/plugins/dist/modules/data/host/local-data-directory-call.js');
  const w = await directoryWorld();
  const args = { projectPath: 'selected' };
  const origin = {
    kind: 'executing' as const,
    callId: newEntityId(),
    attemptId: newEntityId(),
    generation: 2,
    bindingDigest: textDigest('binding')
  };
  const parent = { capability: 'data.directory.sync', arguments: args, origin };
  const controller = new AbortController();
  const call = createDataDirectoryCallCompletion(w.inv.operationId, parent, controller.signal);
  expect(call.peek(w.inv.operationId, parent.capability, args, origin)).toBeNull();
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, args);
  expect(() => call.complete(structuredClone(result))).toThrow('data_directory_call_invalid');
  call.complete(result);
  expect(call.peek(w.inv.operationId, parent.capability, args, origin)).toEqual(
    dataDomain.dataDirectoryCompletion(result)
  );
  for (const key of ['callId', 'attemptId', 'bindingDigest', 'generation'] as const) {
    expect(() =>
      call.peek(w.inv.operationId, parent.capability, args, {
        ...origin,
        [key]: key === 'generation' ? 3 : newEntityId()
      })
    ).toThrow('data_directory_call_invalid');
  }
  expect(() => call.peek(newEntityId(), parent.capability, args, origin)).toThrow(
    'data_directory_call_invalid'
  );
  expect(() => call.peek(w.inv.operationId, 'data.ingest', args, origin)).toThrow(
    'data_directory_call_invalid'
  );
  expect(() =>
    call.peek(w.inv.operationId, parent.capability, { projectPath: 'elsewhere' }, origin)
  ).toThrow('data_directory_call_invalid');
  expect(() => call.complete(result)).toThrow('data_directory_call_invalid');
  call.close();
  expect(() => call.peek(w.inv.operationId, parent.capability, args, origin)).toThrow(
    'data_directory_call_expired'
  );
});

it('rejects completion for another original scope and preserves cancellation of the call', async () => {
  const { createDataDirectoryCallCompletion } =
    await import('../packages/plugins/dist/modules/data/host/local-data-directory-call.js');
  const w = await directoryWorld();
  const args = { projectPath: 'selected' };
  const origin = {
    kind: 'executing' as const,
    callId: newEntityId(),
    attemptId: newEntityId(),
    generation: 1,
    bindingDigest: textDigest('binding')
  };
  const parent = { capability: 'data.directory.sync', arguments: args, origin };
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, args);
  const controller = new AbortController();
  expect(() =>
    createDataDirectoryCallCompletion(newEntityId(), parent, controller.signal).complete(result)
  ).toThrow('data_directory_call_invalid');
  const call = createDataDirectoryCallCompletion(w.inv.operationId, parent, controller.signal);
  parent.origin.attemptId = newEntityId();
  expect(() => call.peek(w.inv.operationId, parent.capability, args, parent.origin)).toThrow(
    'data_directory_call_invalid'
  );
  controller.abort(new Error('call canceled'));
  expect(() => call.complete(result)).toThrow('call canceled');
});

it.each([true, false])(
  'produces directory evidence only from the real completion and checks its full result (dryRun=%s)',
  async (dryRun) => {
    const { createDataSourceEvidence, validateDataDirectoryEvidence } =
      await import('@keeco/plugins/data/host/source-evidence');
    const w = await directoryWorld();
    const args = { projectPath: 'selected', dryRun };
    const result = await syncDataDirectory(db, w.store, w.port, w.inv, args);
    const evidence = createDataSourceEvidence('data.directory.sync', w.inv, [], result);
    expect(evidence.coverage).toBe('directory');
    expect(evidence.sources).toHaveLength(1);
    expect(validateDataDirectoryEvidence(evidence, args, result)).toEqual(
      dataDomain.dataDirectoryCompletion(result)
    );
    expect(
      createDataSourceEvidence('data.directory.sync', w.inv, [], structuredClone(result)).coverage
    ).toBe('unsupported');
    for (const changed of [
      { ...result, sourceCount: 0 },
      { ...result, changes: { added: [], removed: [], unchanged: [], modified: [] } },
      { ...result, skipped: ['hidden'] }
    ])
      expect(() => validateDataDirectoryEvidence(evidence, args, changed)).toThrow(
        'data_directory_evidence_invalid'
      );
    expect(() => validateDataDirectoryEvidence({ ...evidence, sources: [] }, args, result)).toThrow(
      'data_directory_evidence_invalid'
    );
    expect(() =>
      validateDataDirectoryEvidence(evidence, { ...args, recursive: true }, result)
    ).toThrow('data_directory_evidence_invalid');
  }
);

it('keeps deleted-file metadata in empty directory evidence without adding old file reads', async () => {
  const { createDataSourceEvidence, validateDataDirectoryEvidence } =
    await import('@keeco/plugins/data/host/source-evidence');
  const w = await directoryWorld();
  const args = { projectPath: 'selected', dryRun: false };
  await syncDataDirectory(db, w.store, w.port, w.inv, args);
  await rm(w.filename);
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, args);
  const evidence = createDataSourceEvidence('data.directory.sync', w.inv, [], result);
  expect(evidence.coverage).toBe('directory');
  expect(evidence.sources).toEqual([]);
  const facts = validateDataDirectoryEvidence(evidence, args, result);
  expect(facts.before.sources).toHaveLength(1);
  expect(facts.listing.directories).toEqual(['selected']);
});

it('rejects malformed previous completion metadata before mutating sources or builds', async () => {
  const w = await directoryWorld();
  const args = { projectPath: 'selected', dryRun: false };
  await syncDataDirectory(db, w.store, w.port, w.inv, args);
  const before = JSON.parse(
    String((await db.query('SELECT sources FROM data_directories')).rows[0]!.sources)
  );
  before[0].generationId = 'invalid';
  await db.query('UPDATE data_directories SET sources=?', [JSON.stringify(before)]);
  const generations = (await db.query('SELECT * FROM data_generations')).rows;
  const builds = (await db.query('SELECT * FROM data_publication_builds')).rows;
  await writeFile(w.filename, 'Changed source for import');
  await expect(syncDataDirectory(db, w.store, w.port, w.inv, args)).rejects.toThrow();
  expect((await db.query('SELECT * FROM data_generations')).rows).toEqual(generations);
  expect((await db.query('SELECT * FROM data_publication_builds')).rows).toEqual(builds);
});

it('uses the original listing and one final verification when selecting a directory snapshot', async () => {
  const w = await directoryWorld();
  const listed = vi.spyOn(w.port, 'list');
  const selected = await dataDomain.selectDataDirectoryObservation(db, w.port, w.inv, {
    projectPath: 'selected'
  });
  expect(listed).toHaveBeenCalledTimes(2);
  await selected.withRead(async () => {
    await db.query('SELECT 1');
  });
  expect(listed).toHaveBeenCalledTimes(4);
});

it('checks completion once at selection and on both sides of actual consumption', async () => {
  const w = await directoryWorld();
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected' });
  const read = vi.spyOn(w.port, 'read');
  const selected = await dataDomain.selectDataDirectoryCompletion(
    db,
    w.port,
    w.inv,
    dataDomain.dataDirectoryCompletion(result),
    'executing'
  );
  expect(read).toHaveBeenCalledTimes(1);
  await selected.withRead(async () => {
    await db.query('SELECT 1');
  });
  expect(read).toHaveBeenCalledTimes(3);
});

it('observes and verifies a multi-file directory in one initial read interval', async () => {
  const w = await directoryWorld();
  await writeFile(join(root, 'selected', 'two.txt'), 'Second file');
  await writeFile(join(root, 'selected', 'three.txt'), 'Third file');
  const selected = await dataDomain.selectDataDirectoryObservation(db, w.port, w.inv, {
    projectPath: 'selected'
  });
  let intervals = 0;
  w.store.authority.withRead = (_inv, task) => {
    intervals++;
    return selected.withRead(task);
  };
  const listed = vi.spyOn(w.port, 'list');
  const read = vi.spyOn(w.port, 'read');
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected' });
  expect(result).toMatchObject({ dryRun: true, sourceCount: 3 });
  expect(intervals).toBe(2); // Target, initial observation including its verification.
  expect(listed).toHaveBeenCalledTimes(6); // Both boundaries of each interval plus the two actual lists.
  expect(read).toHaveBeenCalledTimes(6); // Every file is observed and finally rechecked.
  expect((await db.query('SELECT * FROM data_directories')).rows).toEqual([]);
});

it.each(['cancel', 'host-revoke', 'source-change', 'byte-budget'] as const)(
  'preserves multi-file observation failure boundaries (%s)',
  async (change) => {
    const w = await directoryWorld(true);
    await writeFile(join(root, 'selected', 'two.txt'), 'Second file');
    if (change === 'byte-budget') {
      await writeFile(w.filename, 'a'.repeat(17 * 1024 * 1024));
      await writeFile(join(root, 'selected', 'two.txt'), 'b'.repeat(17 * 1024 * 1024));
    }
    const controller = new AbortController();
    const invocation = { ...w.inv, signal: controller.signal };
    let revoked = false;
    const assertInvocation = w.port.assertInvocation!.bind(w.port);
    vi.spyOn(w.port, 'assertInvocation').mockImplementation(async (inv) => {
      await assertInvocation(inv);
      if (revoked) throw new Error('directory_host_revoked');
    });
    const read = w.port.read.bind(w.port);
    let reads = 0;
    vi.spyOn(w.port, 'read').mockImplementation(async (path) => {
      const file = await read(path);
      if (++reads === 1) {
        if (change === 'cancel') controller.abort(new Error('directory_cancelled'));
        if (change === 'host-revoke') revoked = true;
        if (change === 'source-change') await writeFile(join(root, path), 'Changed source');
      }
      return file;
    });
    const error = {
      cancel: 'directory_cancelled',
      'host-revoke': 'directory_host_revoked',
      'source-change': 'data_directory_changed',
      'byte-budget': 'data_directory_byte_budget'
    }[change];
    await expect(
      syncDataDirectory(db, w.store, w.port, invocation, { projectPath: 'selected', dryRun: false })
    ).rejects.toThrow(error);
    if (change === 'cancel' || change === 'host-revoke') expect(reads).toBe(1);
    expect((await db.query('SELECT * FROM data_directories')).rows).toEqual([]);
    expect((await db.query('SELECT * FROM data_generations')).rows).toEqual([]);
    expect((await db.query('SELECT * FROM data_publication_builds')).rows).toEqual([]);
  }
);

it.each(['executing', 'recorded'] as const)(
  'checks immediate completion consumption at two boundaries (%s)',
  async (phase) => {
    const w = await directoryWorld();
    const result = await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected' });
    const listed = vi.spyOn(w.port, 'list');
    const read = vi.spyOn(w.port, 'read');
    const value = await dataDomain.consumeDataDirectoryCompletion(
      db,
      w.port,
      w.inv,
      dataDomain.dataDirectoryCompletion(result),
      phase,
      async (selected) => {
        expect(selected.facts.projectPath).toBe('selected');
        expect(listed).toHaveBeenCalledTimes(1);
        await db.query('SELECT 1');
        return 'consumed';
      }
    );
    expect(value).toBe('consumed');
    expect(listed).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(phase === 'executing' ? 2 : 0);
  }
);

it.each(['cancel', 'host', 'project', 'scope', 'collection', 'build'] as const)(
  'rejects immediate completion changes at the final read boundary (%s)',
  async (change) => {
    const w = await directoryWorld();
    const controller = new AbortController();
    const collection = (await dataDomain.dataCollections(
      db,
      w.store.authority,
      w.inv,
      'data.collection.create',
      { name: 'Immediate completion' }
    )) as { collectionId: string };
    const inv = { ...w.inv, signal: controller.signal, collectionId: collection.collectionId };
    const result = await syncDataDirectory(db, w.store, w.port, inv, {
      projectPath: 'selected',
      dryRun: false,
      collectionId: collection.collectionId
    });
    const facts = dataDomain.dataDirectoryCompletion(result)!;
    const outside = new AsyncResource('immediate-completion-control');
    try {
      await expect(
        dataDomain.consumeDataDirectoryCompletion(db, w.port, inv, facts, 'recorded', async () => {
          await db.query('SELECT 1');
          await outside.runInAsyncScope(async () => {
            if (change === 'cancel') {
              controller.abort(new Error('completion_cancelled'));
              inv.signal = new AbortController().signal;
            }
            if (change === 'host') w.allow(false);
            if (change === 'project')
              vi.spyOn(w.port, 'target').mockResolvedValue({ projectId: newEntityId() });
            if (change === 'scope') inv.operationId = newEntityId();
            if (change === 'collection')
              await db.query('DELETE FROM data_collections WHERE id=?', [collection.collectionId]);
            if (change === 'build')
              await db.query('DELETE FROM data_publication_builds WHERE id=?', [
                facts.after!.buildId
              ]);
          });
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
    }
  }
);

it('does not disclose immediate completion facts when the original host is already revoked', async () => {
  const w = await directoryWorld();
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected' });
  w.allow(false);
  const consume = vi.fn(async () => 'should not disclose');
  await expect(
    dataDomain.consumeDataDirectoryCompletion(
      db,
      w.port,
      w.inv,
      dataDomain.dataDirectoryCompletion(result),
      'recorded',
      consume
    )
  ).rejects.toThrow();
  expect(consume).not.toHaveBeenCalled();
});

it('expires immediate callback SQL before the final source checks', async () => {
  const w = await directoryWorld();
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected' });
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  let late!: Promise<unknown>;
  let returned = false;
  const target = w.port.target.bind(w.port);
  vi.spyOn(w.port, 'target').mockImplementation(async () => {
    if (returned) {
      const refused = expect(late).rejects.toThrow('sqlite_lifecycle_revoked');
      release();
      await refused;
      returned = false;
    }
    return target();
  });
  await dataDomain.consumeDataDirectoryCompletion(
    db,
    w.port,
    w.inv,
    dataDomain.dataDirectoryCompletion(result),
    'recorded',
    async () => {
      late = ready.then(() => db.query('SELECT 1'));
      returned = true;
    }
  );
});

it('does not repeat the post-freeze observation when no removal work intervenes', async () => {
  const w = await directoryWorld();
  const list = vi.spyOn(w.port, 'list');
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, {
    projectPath: 'selected',
    dryRun: false
  });
  expect(result.changes.removed).toEqual([]);
  expect(list).toHaveBeenCalledTimes(4); // Initial, before import, after import, after freeze.
  expect((await db.query('SELECT revision FROM data_directories')).rows).toEqual([{ revision: 1 }]);
});

it('keeps the final observation after actual source removal work', async () => {
  const w = await directoryWorld();
  await syncDataDirectory(db, w.store, w.port, w.inv, { projectPath: 'selected', dryRun: false });
  await rm(w.filename);
  const list = vi.spyOn(w.port, 'list');
  const result = await syncDataDirectory(db, w.store, w.port, w.inv, {
    projectPath: 'selected',
    dryRun: false
  });
  expect(result.changes.removed).toEqual(['selected/one.txt']);
  expect(list).toHaveBeenCalledTimes(5); // Removal awaits retain their own final verification.
  expect((await db.query('SELECT revision FROM data_directories')).rows).toEqual([{ revision: 2 }]);
});

it.each([false, true])(
  'does not consult unrelated source authorities while preparing a directory (empty=%s)',
  async (empty) => {
    const w = await directoryWorld();
    const filename = join(root, 'outside.txt');
    const text = 'An unrelated original in the same conversation.';
    await writeFile(filename, text);
    const source: VersionRef = {
      resource: { kind: 'keeco', owner: 'document', entityId: newEntityId() },
      revision: '1',
      digest: textDigest(text),
      readMode: 'conditional'
    };
    const other = await openUnifiedDataStore(
      db,
      { read: async () => readFile(filename, 'utf8') },
      {},
      w.store.authority
    );
    const stored = await other.store(w.inv, source, 'document', null, 'outside.txt');
    if (empty) await rm(w.filename);
    const seen: VersionRef[] = [];
    w.store.resources.visible = async (_inv, candidate) => {
      seen.push(candidate);
      if (candidate.resource.kind === 'keeco' && candidate.resource.owner === 'document')
        throw new Error('unrelated_source_authority');
      return true;
    };
    const result = await syncDataDirectory(db, w.store, w.port, w.inv, {
      projectPath: 'selected',
      dryRun: false
    });
    expect(result.sourceCount).toBe(empty ? 0 : 1);
    const facts = dataDomain.dataDirectoryCompletion(result)!;
    expect(facts.after!.generationIds).not.toContain(stored.generationId);
    expect(facts.after!.generationIds).toHaveLength(empty ? 0 : 1);
    expect(
      seen.every(
        (candidate) =>
          candidate.resource.kind === 'keeco' && candidate.resource.owner === 'test-file'
      )
    ).toBe(true);
    expect((await other.list(w.inv, [stored.generationId]))[0]?.text).toBe(text);
    expect(await readFile(filename, 'utf8')).toBe(text);
  }
);
