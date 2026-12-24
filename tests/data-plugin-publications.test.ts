import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { AsyncResource } from 'node:async_hooks';
// Real SQLite/filesystem contract tests. No model calls or model substitutes.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { access, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  DataPublications,
  UnifiedDataStore,
  textDigest,
  exploreData,
  type DataInvocation,
  type VersionRef
} from '@keeco/plugins/data';
import { openUnifiedDataStore, openDataPublications } from './helpers/local-stores.js';
import { createDataReaderSweep } from '../packages/plugins/dist/modules/data/host/local-data-chat.js';

let root: string,
  db: SqliteDatabase,
  store: UnifiedDataStore,
  publications: DataPublications,
  allowed: boolean;
const inv: DataInvocation = {
  subjectId: newEntityId(),
  operationId: newEntityId(),
  sessionId: newEntityId(),
  installationId: newEntityId(),
  releaseDigest: 'sha256:' + 'b'.repeat(64),
  signal: new AbortController().signal
};
async function open() {
  db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  await ensureTestLocalOwner(db);
  const path = (source: VersionRef) => {
    if (!allowed || source.resource.kind !== 'keeco') throw new Error('source_denied');
    return join(root, source.resource.entityId);
  };
  store = await openUnifiedDataStore(
    db,
    {
      read: async (_inv, source) => readFile(path(source), 'utf8'),
      authorizeRead: async (_inv, source) => access(path(source))
    },
    {},
    {
      authorize: async () => {
        if (!allowed) throw new Error('query_denied');
      }
    }
  );
  publications = await openDataPublications(db, store);
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-data-publications-'));
  allowed = true;
  await open();
});
afterEach(async () => {
  await db?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
async function source(text: string, entityId = newEntityId(), previous: string | null = null) {
  await writeFile(join(root, entityId), text);
  const ref: VersionRef = {
    resource: { kind: 'keeco', owner: 'test-file', entityId },
    revision: textDigest(text),
    digest: textDigest(text),
    readMode: 'conditional'
  };
  return { ...(await store.store(inv, ref, 'document', previous)), entityId };
}
async function prepare(ids: string[]) {
  const result = (await publications.call(inv, 'data.workspace.prepare', {
    generationIds: ids
  })) as { buildId: string };
  return { buildId: result.buildId };
}
async function publish(ids: string[]) {
  return publications.call(inv, 'data.workspace.publish', await prepare(ids)) as Promise<{
    id: string;
    epoch: number;
  }>;
}
async function begin(revisionId?: string) {
  return publications.call(inv, 'data.read.begin', { revisionId }) as Promise<{
    readId: string;
    revisionId: string;
  }>;
}

it('keeps idle reader sweeps read-only and rechecks leases at deletion', async () => {
  await db.query('CREATE TABLE agent_runs(id TEXT PRIMARY KEY, status TEXT NOT NULL)');
  await db.query("INSERT INTO agent_runs VALUES (?, 'running')", [inv.operationId]);
  await publish([(await source('Live reader')).generationId]);
  const read = await begin();
  const sweep = createDataReaderSweep(db);
  const committed = vi.fn();
  const unsubscribe = db.onCommit(committed);
  await sweep();
  unsubscribe();
  expect(committed).not.toHaveBeenCalled();

  const expire = () => db.query('UPDATE data_publication_readers SET expires_at=0');
  await expire();
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementationOnce(async (statements) => {
    await db.query('UPDATE data_publication_readers SET expires_at=?', [Date.now() + 60_000]);
    return transaction(statements);
  });
  await sweep();
  const readers = async () => (await db.query('SELECT id FROM data_publication_readers')).rows;
  expect(await readers()).toEqual([{ id: read.readId }]);
  await expire();
  await sweep();
  expect(await readers()).toEqual([]);
  await begin();
  await db.query("UPDATE agent_runs SET status='succeeded'");
  await sweep();
  expect(await readers()).toEqual([]);
});

it('selects pinned read references without renewing the lease or consuming authorized content', async () => {
  const first = await source('Pinned source');
  const old = await publish([first.generationId]);
  const read = await begin();
  const second = await source('Current source', first.entityId, first.generationId);
  await publish([second.generationId]);
  const before = (
    await db.query('SELECT expires_at FROM data_publication_readers WHERE id=?', [read.readId])
  ).rows;
  const content = vi.spyOn(store.resources, 'read');
  const authorize = vi.spyOn(store.authority, 'authorize');
  allowed = false;
  const selected = await DataPublications.selectReadSources(db, inv, read.readId);
  expect(selected.revisionId).toBe(old.id);
  expect(selected.catalog.map((row) => row.id)).toEqual([first.generationId]);
  expect(selected.catalog[0]).not.toHaveProperty('text');
  expect(content).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
  expect(
    (await db.query('SELECT expires_at FROM data_publication_readers WHERE id=?', [read.readId]))
      .rows
  ).toEqual(before);
  await expect(publications.reader(inv, read.readId)).rejects.toThrow('query_denied');
});

it('selects the current published head without opening a reader or consuming content', async () => {
  const first = await source('First published source');
  await publish([first.generationId]);
  const second = await source('Current published source');
  const current = await publish([second.generationId]);
  const content = vi.spyOn(store.resources, 'read');
  const authorize = vi.spyOn(store.resources, 'authorizeRead');
  const selected = await DataPublications.selectHeadSources(db, inv);
  expect(selected.revisionId).toBe(current.id);
  expect(selected.catalog.map((item) => item.id)).toEqual([second.generationId]);
  expect((await db.query('SELECT * FROM data_publication_readers')).rows).toEqual([]);
  expect(content).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
  await selected.withRead(async () => {
    expect((await begin()).revisionId).toBe(current.id);
  });
});

it('selects only retained sources in the original history page including pruned entries', async () => {
  const first = await source('Old history source');
  const oldest = await publish([first.generationId]);
  const second = await source('Middle history source');
  const middle = await publish([second.generationId]);
  const third = await source('Newest history source');
  const newest = await publish([third.generationId]);
  await db.query('UPDATE data_publications SET manifest=NULL WHERE id=?', [middle.id]);
  const content = vi.spyOn(store.resources, 'read');
  const authorize = vi.spyOn(store.resources, 'authorizeRead');
  const selected = await DataPublications.selectHistorySources(db, inv, { offset: 1, limit: 2 });
  expect(selected.revisionIds).toEqual([oldest.id]);
  expect(selected.catalog.map((item) => item.id)).toEqual([first.generationId]);
  expect(content).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
  await selected.withRead(async () => {
    const history = (await publications.call(inv, 'data.workspace.history', {
      offset: 1,
      limit: 2
    })) as { revisions: { id: string }[]; revisionId: string };
    expect(history.revisions.map((item) => item.id)).toEqual([middle.id, oldest.id]);
    expect(history.revisionId).toBe(newest.id);
  });
  const empty = await DataPublications.selectHistorySources(db, inv, { offset: 5, limit: 1 });
  expect(empty.catalog).toEqual([]);
  await empty.withRead(async () => {});
});

it('proves an empty current head without creating one and rejects a later first publication', async () => {
  const selected = await DataPublications.selectHeadSources(db, inv);
  expect(selected.revisionId).toBeNull();
  expect(selected.catalog).toEqual([]);
  expect((await db.query('SELECT * FROM data_publication_heads')).rows).toEqual([]);
  await selected.withRead(async () => {});
  await publish([(await source('First publication')).generationId]);
  await expect(selected.withRead(async () => {})).rejects.toThrow();
});

it.each(['head', 'history'] as const)(
  'keeps %s source selection in its original owner, installation and conversation scope',
  async (kind) => {
    await publish([(await source('Private published source')).generationId]);
    for (const field of ['subjectId', 'installationId', 'sessionId'] as const) {
      const other = { ...inv, [field]: newEntityId() };
      const selected =
        kind === 'head'
          ? await DataPublications.selectHeadSources(db, other)
          : await DataPublications.selectHistorySources(db, other);
      expect(selected.catalog).toEqual([]);
      await selected.withRead(async () => {});
      other[field] = inv[field]!;
      await expect(async () => selected.withRead(async () => {})).rejects.toThrow();
    }
  }
);

it.each(['head', 'history'] as const)(
  'expires detached SQL and observes original cancellation for %s source selection',
  async (kind) => {
    await publish([(await source('Original source')).generationId]);
    const controller = new AbortController();
    const request = { ...inv, signal: controller.signal };
    const selected =
      kind === 'head'
        ? await DataPublications.selectHeadSources(db, request)
        : await DataPublications.selectHistorySources(db, request);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late!: Promise<unknown>;
    await selected.withRead(async () => {
      late = gate.then(() => db.query('SELECT 1'));
    });
    const rejected = expect(late).rejects.toThrow();
    release();
    await rejected;
    controller.abort(new Error('original_cancelled'));
    await expect(async () => selected.withRead(async () => {})).rejects.toThrow(
      'original_cancelled'
    );
  }
);

it('deduplicates history sources while retaining every revision proof and excludes lookahead sources', async () => {
  const first = await source('Lookahead source');
  await publish([first.generationId]);
  const second = await source('Shared selected source');
  const older = await publish([second.generationId]);
  const newest = await publish([second.generationId]);
  const selected = await DataPublications.selectHistorySources(db, inv, { limit: 2 });
  expect(selected.revisionIds).toEqual([newest.id, older.id]);
  expect(selected.catalog.map((entry) => entry.id)).toEqual([second.generationId]);
  await db.query('UPDATE data_publications SET manifest=NULL WHERE id=?', [older.id]);
  await expect(selected.withRead(async () => {})).rejects.toThrow();
});

it.each(['pruned', 'missing'] as const)(
  'does not treat a %s current revision as an empty head',
  async (change) => {
    const published = await publish([(await source('Current source')).generationId]);
    await db.query(
      change === 'pruned'
        ? 'UPDATE data_publications SET manifest=NULL WHERE id=?'
        : 'DELETE FROM data_publications WHERE id=?',
      [published.id]
    );
    await expect(DataPublications.selectHeadSources(db, inv)).rejects.toThrow(
      'data_no_published_revision'
    );
  }
);

it.each(['head', 'history'] as const)(
  'fences %s selection when its original head changes after the final read',
  async (kind) => {
    const first = await source('Original head source');
    const oldest = await publish([first.generationId]);
    await publish([first.generationId]);
    const selected =
      kind === 'head'
        ? await DataPublications.selectHeadSources(db, inv)
        : await DataPublications.selectHistorySources(db, inv, { limit: 1 });
    const outside = new AsyncResource('publication-head-control');
    try {
      await expect(
        selected.withRead(async () => {
          await db.query('SELECT 1');
          await outside.runInAsyncScope(() =>
            db.query('UPDATE data_publication_heads SET revision_id=?,epoch=epoch+1', [oldest.id])
          );
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
    }
  }
);

it.each(['pruned', 'order', 'source', 'lookahead'] as const)(
  'fences a history page when %s changes after the final read',
  async (change) => {
    const first = await source('History source');
    const oldest = await publish([first.generationId]);
    const latest = await publish([first.generationId]);
    const selected = await DataPublications.selectHistorySources(db, inv, { limit: 1 });
    const outside = new AsyncResource('publication-history-control');
    try {
      await expect(
        selected.withRead(async () => {
          await db.query('SELECT 1');
          await outside.runInAsyncScope(async () => {
            if (change === 'pruned')
              await db.query('UPDATE data_publications SET manifest=NULL WHERE id=?', [latest.id]);
            else if (change === 'order')
              await db.query('UPDATE data_publications SET created_at=? WHERE id=?', [
                Date.now() + 1000,
                oldest.id
              ]);
            else if (change === 'source')
              await db.query(
                "UPDATE data_generations SET representation=json_set(representation,'$.name','Changed') WHERE id=?",
                [first.generationId]
              );
            else await db.query('DELETE FROM data_publications WHERE id=?', [oldest.id]);
          });
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
    }
  }
);

it('selects original build references without freezing, reading bytes or following the live head', async () => {
  const first = await source('Original build source');
  const build = await prepare([first.generationId]);
  const prepared = await DataPublications.selectBuildSources(db, inv, build.buildId);
  expect(prepared.frozen).toBe(false);
  await publications.call(inv, 'data.build.freeze', build);
  await source('Changed live source', first.entityId, first.generationId);
  const content = vi.spyOn(store.resources, 'read');
  const authorize = vi.spyOn(store.resources, 'authorizeRead');
  const selected = await DataPublications.selectBuildSources(
    db,
    { ...inv, operationId: newEntityId() },
    build.buildId
  );
  expect(selected.frozen).toBe(true);
  expect(selected.catalog.map((item) => item.id)).toEqual([first.generationId]);
  expect(selected.catalog[0]).not.toHaveProperty('text');
  expect(content).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
});

it.each([false, true])(
  'proves the original prepare diff after publish with parent=%s without consuming old sources',
  async (withParent) => {
    const previous = await source('Previous removed source');
    const parent = withParent ? await publish([previous.generationId]) : null;
    const next = await source('New selected source');
    const result = (await publications.call(inv, 'data.workspace.prepare', {
      generationIds: [next.generationId]
    })) as { buildId: string; revisionId: string | null; epoch: number; changes: unknown };
    await publications.call(inv, 'data.build.freeze', { buildId: result.buildId });
    await publications.call(inv, 'data.workspace.publish', { buildId: result.buildId });
    const read = vi.spyOn(store.resources, 'read');
    const authorize = vi.spyOn(store.resources, 'authorizeRead');
    const selected = await DataPublications.selectPreparationSources(db, inv, result.buildId);
    expect(selected.parentRevisionId).toBe(parent?.id ?? null);
    expect(selected.parentEpoch).toBe(result.epoch);
    expect(selected.changes).toEqual(result.changes);
    expect(selected.catalog.map((row) => row.id)).toEqual([next.generationId]);
    expect(selected.frozen).toBe(true);
    expect(read).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    await selected.withRead(async () => {});
  }
);

it('reproduces all original prepare diff classes from retained identity metadata', async () => {
  const modified = await source('Before');
  const unchanged = await source('Unchanged');
  const removed = await source('Removed');
  await publish([modified.generationId, unchanged.generationId, removed.generationId]);
  const replacement = await source('After', modified.entityId, modified.generationId);
  const added = await source('Added');
  const args = {
    generationIds: [replacement.generationId, unchanged.generationId, added.generationId]
  };
  const output = (await publications.call(inv, 'data.workspace.prepare', args)) as {
    buildId: string;
    changes: unknown;
  };
  const selected = await DataPublications.selectPreparationSources(db, inv, output.buildId);
  expect(selected.changes).toEqual({
    added: [added.generationId],
    modified: [replacement.generationId],
    unchanged: [unchanged.generationId],
    removed: [removed.generationId]
  });
  expect(selected.changes).toEqual(output.changes);
  expect(selected.catalog.map((entry) => entry.id)).toEqual(args.generationIds);
});

it('prepares a replacement without consuming the removed source content, rows or vectors', async () => {
  const previous = await source('Old private content');
  await publish([previous.generationId]);
  const next = await source('New authorized content');
  const transaction = db.transaction.bind(db);
  const intercepted = vi.spyOn(db, 'transaction').mockImplementation(async (statements) => {
    if (
      statements.some(
        (statement) =>
          /data_generation_(content|rows)/.test(statement.sql) &&
          statement.params?.includes(previous.generationId)
      )
    )
      throw new Error('previous_payload_consumed');
    return transaction(statements);
  });
  try {
    const result = await publications.call(inv, 'data.workspace.prepare', {
      generationIds: [next.generationId]
    });
    expect(result).toMatchObject({
      changes: {
        added: [next.generationId],
        modified: [],
        unchanged: [],
        removed: [previous.generationId]
      }
    });
  } finally {
    intercepted.mockRestore();
  }
});

it.each(['owner', 'missing', 'identity', 'parent', 'duplicate'] as const)(
  'refuses invalid previous %s metadata before preparing a new build',
  async (changed) => {
    const previous = await source('Previous source');
    const parent = await publish([previous.generationId]);
    const next = await source('Next source');
    const before = (await db.query('SELECT id FROM data_publication_builds ORDER BY id')).rows;
    if (changed === 'owner')
      await db.query('UPDATE data_generations SET owner_id=? WHERE id=?', [
        newEntityId(),
        previous.generationId
      ]);
    if (changed === 'missing')
      await db.query('DELETE FROM data_generations WHERE id=?', [previous.generationId]);
    if (changed === 'identity')
      await db.query(
        "UPDATE data_generations SET representation=json_set(representation,'$.id',?) WHERE id=?",
        [newEntityId(), previous.generationId]
      );
    if (changed === 'parent')
      await db.query('UPDATE data_publications SET manifest=NULL WHERE id=?', [parent.id]);
    if (changed === 'duplicate')
      await db.query(
        "UPDATE data_publications SET manifest=json_set(manifest,'$.sources',json(?)) WHERE id=?",
        [JSON.stringify([previous.generationId, previous.generationId]), parent.id]
      );
    await expect(prepare([next.generationId])).rejects.toThrow();
    expect((await db.query('SELECT id FROM data_publication_builds ORDER BY id')).rows).toEqual(
      before
    );
  }
);

it.each(['preparation', 'reader'] as const)(
  'rejects a changed original %s release after the final read',
  async (kind) => {
    const first = await source('Preparation release');
    const build = await prepare([first.generationId]);
    const request = { ...inv };
    await publications.call(inv, 'data.workspace.publish', build);
    const selected =
      kind === 'preparation'
        ? await DataPublications.selectPreparationSources(db, request, build.buildId)
        : await DataPublications.selectReadSources(db, request, (await begin()).readId);
    await expect(
      selected.withRead(async () => {
        await db.query('SELECT 1');
        request.releaseDigest = textDigest('changed release');
      })
    ).rejects.toThrow();
  }
);

it.each(['build', 'revision', 'preparation', 'reader'] as const)(
  'expires detached %s SQL before the final retained proof completes',
  async (kind) => {
    const first = await source('Retained tail window');
    const build = await prepare([first.generationId]);
    const published = (await publications.call(inv, 'data.workspace.publish', build)) as {
      id: string;
    };
    const selected =
      kind === 'reader'
        ? await DataPublications.selectReadSources(db, inv, (await begin()).readId)
        : kind === 'build'
          ? await DataPublications.selectBuildSources(db, inv, build.buildId)
          : kind === 'preparation'
            ? await DataPublications.selectPreparationSources(db, inv, build.buildId)
            : await DataPublications.selectRevisionSources(db, inv, published.id);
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
    const query = db.query.bind(db);
    const spy = vi.spyOn(db, 'query').mockImplementation(async (...args) => {
      if (returned && !paused && args[0] === 'SELECT 1') {
        paused = true;
        enter();
        await tailGate;
      }
      return query(...args);
    });
    const pending = selected.withRead(async () => {
      late = lateGate.then(() => db.query('SELECT 2'));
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
      spy.mockRestore();
    }
  }
);

it.each([
  'parent',
  'epoch',
  'parent-manifest',
  'parent-source',
  'parent-table',
  'new-table'
] as const)('fences original preparation %s after the last read', async (change) => {
  const previous = await source('Old source');
  const parent = await publish([previous.generationId]);
  const next = await source('New source');
  const build = await prepare([next.generationId]);
  const selected = await DataPublications.selectPreparationSources(db, inv, build.buildId);
  const outside = new AsyncResource('preparation-control');
  try {
    await expect(
      selected.withRead(async () => {
        await db.query('SELECT 1');
        await outside.runInAsyncScope(() => {
          if (change === 'parent' || change === 'epoch')
            return db.query(`UPDATE data_publication_builds SET ${change}=? WHERE id=?`, [
              change === 'parent' ? newEntityId() : 99,
              build.buildId
            ]);
          if (change === 'parent-manifest')
            return db.query('UPDATE data_publications SET manifest=NULL WHERE id=?', [parent.id]);
          return db.query(
            `UPDATE data_generations SET representation=json_set(representation,'$.${change === 'parent-source' ? 'source.resource.entityId' : 'table.key'}',?) WHERE id=?`,
            [newEntityId(), change === 'new-table' ? next.generationId : previous.generationId]
          );
        });
      })
    ).rejects.toThrow();
  } finally {
    outside.emitDestroy();
  }
});

it.each(['missing', 'pruned', 'different-sources'] as const)(
  'refuses to treat a prepared build as frozen when its published revision is %s',
  async (change) => {
    const first = await source('Prepared source');
    const build = await prepare([first.generationId]);
    if (change === 'missing') {
      await db.query('UPDATE data_publication_builds SET published_id=? WHERE id=?', [
        newEntityId(),
        build.buildId
      ]);
    } else {
      const published = (await publications.call(inv, 'data.workspace.publish', build)) as {
        id: string;
      };
      const selected = await DataPublications.selectBuildSources(db, inv, build.buildId);
      await db.query(
        change === 'pruned'
          ? 'UPDATE data_publications SET manifest=NULL WHERE id=?'
          : "UPDATE data_publications SET manifest=json_set(manifest,'$.sources',json('[]')) WHERE id=?",
        [published.id]
      );
      await expect(selected.withRead(async () => {})).rejects.toThrow();
    }
    await expect(DataPublications.selectBuildSources(db, inv, build.buildId)).rejects.toThrow(
      'data_build_unavailable'
    );
  }
);

it.each([
  'aborted-build',
  'build-digest',
  'build-sources',
  'pruned-revision',
  'revision-sources',
  'generation'
] as const)('fences retained %s changes even after the last source read', async (change) => {
  const first = await source('Original retained source');
  const build = await prepare([first.generationId]);
  await publications.call(inv, 'data.build.freeze', build);
  const published = (await publications.call(inv, 'data.workspace.publish', build)) as {
    id: string;
  };
  const selected =
    change.startsWith('aborted') || change.startsWith('build')
      ? await DataPublications.selectBuildSources(db, inv, build.buildId)
      : await DataPublications.selectRevisionSources(db, inv, published.id);
  const outside = new AsyncResource('retained-source-control');
  try {
    await expect(
      selected.withRead(async () => {
        await db.query('SELECT 1');
        await outside.runInAsyncScope(() => {
          if (change === 'aborted-build')
            return db.query("UPDATE data_publication_builds SET state='aborted' WHERE id=?", [
              build.buildId
            ]);
          if (change === 'build-digest')
            return db.query('UPDATE data_publication_builds SET frozen_digest=? WHERE id=?', [
              textDigest('changed'),
              build.buildId
            ]);
          if (change === 'build-sources')
            return db.query("UPDATE data_publication_builds SET sources='[]' WHERE id=?", [
              build.buildId
            ]);
          if (change === 'pruned-revision')
            return db.query('UPDATE data_publications SET manifest=NULL WHERE id=?', [
              published.id
            ]);
          if (change === 'revision-sources')
            return db.query(
              "UPDATE data_publications SET manifest=json_set(manifest,'$.sources',json('[]')) WHERE id=?",
              [published.id]
            );
          return db.query(
            "UPDATE data_generations SET representation=json_set(representation,'$.source.revision','changed') WHERE id=?",
            [first.generationId]
          );
        });
      })
    ).rejects.toThrow();
  } finally {
    outside.emitDestroy();
  }
});

it.each(['subjectId', 'installationId', 'sessionId', 'operationId', 'collectionId'] as const)(
  'rejects a read reference selected under another %s',
  async (field) => {
    await publish([(await source('Owned source')).generationId]);
    const read = await begin();
    await expect(
      DataPublications.selectReadSources(db, { ...inv, [field]: newEntityId() }, read.readId)
    ).rejects.toThrow('data_read_context_unavailable');
  }
);

it.each(['subjectId', 'installationId', 'sessionId', 'collectionId'] as const)(
  'rejects retained build and revision references selected under another %s',
  async (field) => {
    const first = await source('Owned retained source');
    const build = await prepare([first.generationId]);
    const published = (await publications.call(inv, 'data.workspace.publish', build)) as {
      id: string;
    };
    const foreign = { ...inv, [field]: newEntityId() };
    await expect(DataPublications.selectBuildSources(db, foreign, build.buildId)).rejects.toThrow(
      'data_build_unavailable'
    );
    await expect(DataPublications.selectRevisionSources(db, foreign, published.id)).rejects.toThrow(
      'data_revision_unavailable'
    );
  }
);

it.each(['build', 'revision'] as const)(
  'expires detached SQL from a retained %s source scope',
  async (kind) => {
    const first = await source('Retained source');
    const build = await prepare([first.generationId]);
    const published = (await publications.call(inv, 'data.workspace.publish', build)) as {
      id: string;
    };
    const selected =
      kind === 'build'
        ? await DataPublications.selectBuildSources(db, inv, build.buildId)
        : await DataPublications.selectRevisionSources(db, inv, published.id);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let late!: Promise<unknown>;
    await selected.withRead(async () => {
      late = (async () => {
        await gate;
        return db.query('SELECT 1');
      })();
    });
    const rejected = expect(late).rejects.toThrow();
    release();
    await rejected;
  }
);

it.each(['closed', 'expired', 'revision', 'manifest', 'generation'] as const)(
  'fences %s changes on each SQL read of a pinned selection',
  async (change) => {
    const first = await source('Pinned source');
    const published = await publish([first.generationId]);
    const read = await begin();
    const selected = await DataPublications.selectReadSources(db, inv, read.readId);
    const outside = new AsyncResource('publication-control');
    const external = {
      query: (...args: Parameters<SqliteDatabase['query']>) =>
        outside.runInAsyncScope(() => db.query(...args))
    };
    try {
      await expect(
        selected.withRead(async () => {
          await db.query('SELECT 1');
          if (change === 'closed')
            await external.query('DELETE FROM data_publication_readers WHERE id=?', [read.readId]);
          if (change === 'expired')
            await external.query('UPDATE data_publication_readers SET expires_at=0 WHERE id=?', [
              read.readId
            ]);
          if (change === 'revision')
            await external.query('UPDATE data_publication_readers SET revision_id=? WHERE id=?', [
              newEntityId(),
              read.readId
            ]);
          if (change === 'manifest')
            await external.query(
              "UPDATE data_publications SET manifest=json_set(manifest,'$.epoch',99) WHERE id=?",
              [published.id]
            );
          if (change === 'generation')
            await external.query(
              "UPDATE data_generations SET representation=json_set(representation,'$.name','Changed') WHERE id=?",
              [first.generationId]
            );
          return db.query('SELECT 1');
        })
      ).rejects.toThrow();
    } finally {
      outside.emitDestroy();
    }
  }
);

it('permits original lease renewal but rejects closure before a read scope returns', async () => {
  await publish([(await source('Pinned source')).generationId]);
  const read = await begin();
  const selected = await DataPublications.selectReadSources(db, inv, read.readId);
  await selected.withRead(async () => {
    await publications.reader(inv, read.readId);
  });
  const outside = new AsyncResource('publication-control');
  const external = {
    query: (...args: Parameters<SqliteDatabase['query']>) =>
      outside.runInAsyncScope(() => db.query(...args))
  };
  try {
    await expect(
      selected.withRead(async () => {
        await db.query('SELECT 1');
        await external.query('DELETE FROM data_publication_readers WHERE id=?', [read.readId]);
        return 'no more SQL';
      })
    ).rejects.toThrow();
  } finally {
    outside.emitDestroy();
  }
});

it('uses current lease time throughout a pinned read interval', async () => {
  await publish([(await source('Pinned source')).generationId]);
  const read = await begin();
  const selected = await DataPublications.selectReadSources(db, inv, read.readId);
  await db.query('UPDATE data_publication_readers SET expires_at=? WHERE id=?', [
    Date.now() + 150,
    read.readId
  ]);
  await expect(
    selected.withRead(async () => {
      await db.query('SELECT 1');
      await new Promise((resolve) => setTimeout(resolve, 200));
      return db.query('SELECT 1');
    })
  ).rejects.toThrow();
});

it('closes inherited pinned read guards for detached SQL consumers', async () => {
  await publish([(await source('Pinned source')).generationId]);
  const read = await begin();
  const selected = await DataPublications.selectReadSources(db, inv, read.readId);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let late!: Promise<unknown>;
  await selected.withRead(async () => {
    late = gate.then(() => db.query('SELECT 1'));
    await db.query('SELECT 1');
  });
  const rejected = expect(late).rejects.toThrow();
  release();
  await rejected;
});

it.each([
  'prepare',
  'verify-prepared',
  'freeze',
  'publish',
  'verify-frozen',
  'history',
  'begin',
  'protect'
] as const)(
  'keeps publication %s source consumption in the original authority read scope',
  async (operation) => {
    const first = await source('Original authorized source');
    const build = await prepare([first.generationId]);
    if (operation === 'verify-frozen') await publications.call(inv, 'data.build.freeze', build);
    const published = ['history', 'begin', 'protect'].includes(operation)
      ? ((await publications.call(inv, 'data.workspace.publish', build)) as { id: string })
      : null;
    const selected = await DataPublications.selectBuildSources(db, inv, build.buildId);
    let active = 0;
    store.authority.withRead = async (_invocation, task) => {
      active++;
      try {
        return await selected.withRead(task);
      } finally {
        active--;
      }
    };
    const read = store.resources.read.bind(store.resources);
    const authorize = store.resources.authorizeRead!.bind(store.resources);
    store.resources.read = async (...args) => {
      if (!active) throw new Error('original_read_scope_missing');
      return read(...args);
    };
    store.resources.authorizeRead = async (...args) => {
      if (!active) throw new Error('original_read_scope_missing');
      await authorize(...args);
    };
    if (operation === 'prepare') await prepare([first.generationId]);
    else if (operation.startsWith('verify'))
      await publications.call(inv, 'data.build.verify', build);
    else if (operation === 'freeze') await publications.call(inv, 'data.build.freeze', build);
    else if (operation === 'publish') await publications.call(inv, 'data.workspace.publish', build);
    else if (operation === 'history') await publications.call(inv, 'data.workspace.history', {});
    else if (operation === 'begin') await begin();
    else
      await publications.call(inv, 'data.workspace.protect', {
        revisionId: published!.id,
        protected: true
      });
    expect(active).toBe(0);
  }
);

it('keeps initial and later pinned source consumption inside the original authority read scope', async () => {
  const first = await source('Pinned source');
  await publish([first.generationId]);
  const read = await begin();
  let active = 0;
  store.authority.withRead = async (_invocation, task) => {
    active++;
    try {
      return await task();
    } finally {
      active--;
    }
  };
  const authorizeRead = store.resources.authorizeRead!.bind(store.resources);
  store.resources.authorizeRead = async (invocation, ref) => {
    if (!active) throw new Error('original_read_scope_missing');
    return authorizeRead(invocation, ref);
  };
  const pinned = await publications.reader(inv, read.readId);
  expect((await pinned.view.list(inv)).map((row) => row.id)).toEqual([first.generationId]);
  expect(
    await exploreData(pinned.view, inv, 'data.read', { generationId: first.generationId })
  ).toMatchObject({ text: 'Pinned source' });
  expect(active).toBe(0);
  allowed = false;
  await expect(pinned.view.list(inv)).rejects.toThrow('query_denied');
  expect(active).toBe(0);
});
it('keeps pinned evidence across source updates and process reopen while new readers see the new head', async () => {
  const first = await source('交付时间：周一');
  const old = await publish([first.generationId]);
  const read = await begin();
  const second = await source('交付时间：周五', first.entityId, first.generationId);
  await expect(publications.assertLiveReadAllowed(inv)).rejects.toThrow(
    'data_read_context_required'
  );
  const next = await publish([second.generationId]);
  const pinned = await publications.reader(inv, read.readId);
  expect(pinned.revisionId).toBe(old.id);
  expect(
    await exploreData(pinned.view, inv, 'data.read', { generationId: first.generationId })
  ).toMatchObject({ text: '交付时间：周一' });
  expect((await begin()).revisionId).toBe(next.id);
  await db.close();
  await open();
  const resumed = await publications.reader(inv, read.readId);
  expect(
    await exploreData(resumed.view, inv, 'data.read', { generationId: first.generationId })
  ).toMatchObject({ text: '交付时间：周一' });
  await expect(
    exploreData(resumed.view, inv, 'data.read', { generationId: second.generationId })
  ).rejects.toThrow('data_source_unavailable');
});
it('refuses source changes during build and concurrent or ABA publications without changing the head', async () => {
  const first = await source('第一版');
  const one = await publish([first.generationId]);
  const stale = await prepare([first.generationId]);
  const second = await source('第二版', first.entityId, first.generationId);
  await expect(publications.call(inv, 'data.workspace.publish', stale)).rejects.toThrow();
  expect((await begin()).revisionId).toBe(one.id);
  const pending = await prepare([second.generationId]);
  const two = await publish([second.generationId]);
  await publications.call(inv, 'data.workspace.rollback', {
    revisionId: one.id,
    expectedRevisionId: two.id,
    expectedEpoch: two.epoch
  });
  await expect(publications.call(inv, 'data.workspace.publish', pending)).rejects.toThrow(
    'data_publication_conflict'
  );
  expect((await begin()).revisionId).toBe(one.id);
});
it('retains active and protected revisions; preview is read-only and closing releases the lease', async () => {
  const first = await source('第一版');
  const one = await publish([first.generationId]);
  const read = await begin();
  const second = await source('第二版', first.entityId, first.generationId);
  await publish([second.generationId]);
  expect(await publications.call(inv, 'data.workspace.collect', {})).toMatchObject({
    revisions: []
  });
  await publications.call(inv, 'data.workspace.protect', { revisionId: one.id, protected: true });
  await publications.call(inv, 'data.read.close', { readId: read.readId });
  await publications.assertLiveReadAllowed(inv);
  expect(await publications.call(inv, 'data.workspace.collect', { dryRun: false })).toMatchObject({
    revisions: []
  });
  await publications.call(inv, 'data.workspace.protect', { revisionId: one.id, protected: false });
  expect(await publications.call(inv, 'data.workspace.collect', {})).toMatchObject({
    dryRun: true,
    revisions: [one.id]
  });
  const still = await begin(one.id);
  await publications.call(inv, 'data.read.close', { readId: still.readId });
  await publications.call(inv, 'data.workspace.collect', { dryRun: false });
  await expect(begin(one.id)).rejects.toThrow('data_revision_unavailable');
  expect(
    (await db.query('SELECT id FROM data_generations WHERE id=?', [first.generationId])).rows
  ).toHaveLength(0);
  expect(
    (await db.query('SELECT id FROM data_generations WHERE id=?', [second.generationId])).rows
  ).toHaveLength(1);
  expect(await readFile(join(root, first.entityId), 'utf8')).toBe('第二版');
});
it('removes all sources in a new revision and retains generations referenced by another collection', async () => {
  const first = await source('共享来源的第一版');
  const one = await publish([first.generationId]);
  const other = { ...inv, sessionId: newEntityId(), operationId: newEntityId() };
  await expect(
    publications.call(other, 'data.workspace.prepare', { generationIds: [first.generationId] })
  ).rejects.toThrow('data_source_unavailable');
  // A different session must explicitly ingest the source before publishing it.
  await store.forResource(other, (await store.list(inv, [first.generationId]))[0]!.source);
  const build = (await publications.call(other, 'data.workspace.prepare', {
    generationIds: [first.generationId]
  })) as { buildId: string };
  await publications.call(other, 'data.workspace.publish', { buildId: build.buildId });
  await source('共享来源的第二版', first.entityId, first.generationId);
  await publish([]);
  expect(
    await exploreData(
      (await publications.reader(inv, (await begin()).readId)).view,
      inv,
      'data.sources',
      {}
    )
  ).toMatchObject({ total: 0 });
  expect(await publications.call(inv, 'data.workspace.collect', { dryRun: false })).toMatchObject({
    revisions: [one.id],
    generations: []
  });
  expect(
    (await db.query('SELECT id FROM data_generations WHERE id=?', [first.generationId])).rows
  ).toHaveLength(1);
});
it('pins no authorization: revocation, cross-account, cross-session, cross-run and expired reads fail', async () => {
  const first = await source('保留原文');
  await publish([first.generationId]);
  const read = await begin();
  const reader = await publications.reader(inv, read.readId);
  for (const other of [
    { subjectId: newEntityId() },
    { sessionId: newEntityId() },
    { operationId: newEntityId() }
  ]) {
    await expect(publications.reader({ ...inv, ...other }, read.readId)).rejects.toThrow(
      'data_read_context_unavailable'
    );
    await expect(reader.view.list({ ...inv, ...other })).rejects.toThrow(
      'data_read_context_unavailable'
    );
  }
  allowed = false;
  await expect(publications.reader(inv, read.readId)).rejects.toThrow('query_denied');
  allowed = true;
  await db.transaction([
    { sql: 'UPDATE data_publication_readers SET expires_at=0 WHERE id=?', params: [read.readId] }
  ]);
  await expect(publications.reader(inv, read.readId)).rejects.toThrow(
    'data_read_context_unavailable'
  );
});

it('freezes exact bytes, resumes across runs, verifies after source updates and releases abandoned builds', async () => {
  const first = await source('冻结版本');
  const build = await prepare([first.generationId]);
  expect(await publications.call(inv, 'data.build.freeze', build)).toMatchObject({
    verified: true,
    state: 'frozen'
  });
  const next = await source('更新版本', first.entityId, first.generationId);
  const resumed = { ...inv, operationId: newEntityId() };
  expect(await publications.call(resumed, 'data.build.verify', build)).toMatchObject({
    verified: true
  });
  const published = (await publications.call(resumed, 'data.workspace.publish', build)) as {
    id: string;
  };
  expect((await publications.reader(inv, (await begin(published.id)).readId)).revisionId).toBe(
    published.id
  );
  const abandoned = await prepare([next.generationId]);
  await publications.call(inv, 'data.build.abort', abandoned);
  await expect(publications.call(inv, 'data.workspace.publish', abandoned)).rejects.toThrow(
    'data_build_aborted'
  );
  await store.forgetSource(inv, next.generationId);
  expect(await publications.call(inv, 'data.workspace.collect', { dryRun: false })).toMatchObject({
    generations: [next.generationId]
  });
});

it('exports through the artifact owner, restores an immutable build and refuses tampering and revoked access', async () => {
  const { ArtifactService, openSqliteArtifactMetaStore, FsBlobStore } =
    await import('@keeco/artifacts');
  const metadata = await openSqliteArtifactMetaStore(db);
  const artifacts = new ArtifactService(metadata, new FsBlobStore(join(root, 'artifacts')));
  const withArchives = await openDataPublications(db, store, {
    put: async (content, name, idempotencyKey) => {
      const { record } = await artifacts.put({
        tenantId: inv.subjectId,
        createdBy: inv.subjectId,
        name,
        mediaType: 'application/json',
        idempotencyKey,
        content: (async function* () {
          yield Buffer.from(content);
        })()
      });
      return { artifactId: record.id, digest: record.digest! };
    },
    read: async (id, digest) => {
      const { record, stream } = await artifacts.open(inv.subjectId, id);
      if (record.createdBy !== inv.subjectId || record.digest !== digest)
        throw new Error('archive_denied');
      const chunks = [];
      for await (const chunk of stream) chunks.push(Buffer.from(chunk));
      return Buffer.concat(chunks).toString('utf8');
    }
  });
  const first = await source('归档的证据');
  const one = await publish([first.generationId]);
  const exported = (await withArchives.call(inv, 'data.workspace.export', {
    revisionId: one.id
  })) as { exportId: string; artifactId: string; digest: string };
  await source('新证据', first.entityId, first.generationId);
  await publish([]);
  expect(await publications.call(inv, 'data.workspace.collect', { dryRun: false })).toMatchObject({
    revisions: []
  });
  const restored = (await withArchives.call(inv, 'data.workspace.restore', {
    artifactId: exported.artifactId,
    digest: exported.digest
  })) as { buildId: string; generationIds: string[] };
  expect(restored.generationIds[0]).not.toBe(first.generationId);
  const restoredRevision = (await withArchives.call(inv, 'data.workspace.publish', {
    buildId: restored.buildId
  })) as { id: string };
  const reader = await publications.reader(inv, (await begin(restoredRevision.id)).readId);
  expect(
    await exploreData(reader.view, inv, 'data.read', { generationId: restored.generationIds[0] })
  ).toMatchObject({ text: '归档的证据' });
  await expect(
    withArchives.call(inv, 'data.workspace.restore', {
      artifactId: exported.artifactId,
      digest: 'sha256:' + '0'.repeat(64)
    })
  ).rejects.toThrow();
  allowed = false;
  await expect(
    withArchives.call(inv, 'data.workspace.restore', {
      artifactId: exported.artifactId,
      digest: exported.digest
    })
  ).rejects.toThrow();
  allowed = true;
  await withArchives.call(inv, 'data.workspace.export.release', { exportId: exported.exportId });
  expect(
    (
      (await publications.call(inv, 'data.workspace.collect', { dryRun: true })) as {
        revisions: string[];
      }
    ).revisions
  ).toContain(one.id);
});
