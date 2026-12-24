import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { DocumentHostAttachments } from '@keeco/execution-plane';
import { prepareAttachmentInput } from '../packages/execution-plane/src/attachment-understanding.js';
import { localFileMetadataBatch } from '../apps/api/src/local-file-metadata-batch.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-file-metadata-batch-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const owner = await ensureTestLocalOwner(db);
  const actor = { tenantId: owner.tenantId, userId: owner.userId };
  const meta = await openSqliteArtifactMetaStore(db);
  const disk = join(root, 'original.txt');
  const artifacts = new ArtifactService(
    meta,
    new FsBlobStore(join(root, 'blobs')),
    undefined,
    undefined,
    undefined,
    { read: () => readFile(disk) }
  );
  const source = new DocumentHostAttachments(artifacts, meta);
  const ids: string[] = [];
  for (let index = 0; index < 4; index++) {
    const file = await artifacts.put({
      tenantId: actor.tenantId,
      createdBy: actor.userId,
      name: `source-${index}.txt`,
      mediaType: 'text/plain',
      content: (async function* () {
        yield Buffer.from(`source ${index}`);
      })()
    });
    ids.push(file.record.id);
  }
  await db.query('CREATE TABLE test_metadata_policy(enabled INTEGER NOT NULL)');
  await db.query('INSERT INTO test_metadata_policy VALUES(1)');
  const hooks = {
    afterRead: async (_id: string) => {},
    afterFiles: async () => {},
    afterSources: async () => {},
    onValidate: async (_count: number) => {}
  };
  const counts = { files: 0, sources: 0, reads: 0, validations: 0 };
  let active = true;
  const batch = localFileMetadataBatch({
    db,
    metadata: async (who, id) => {
      counts.reads++;
      const result = await source.metadata(who, id);
      await hooks.afterRead(id);
      return result;
    },
    input: async (_who, validate, action) => {
      counts.files++;
      return db.withCommitGuard(
        [{ sql: 'SELECT 1 FROM test_metadata_policy WHERE enabled=1', expectRows: 1 }],
        async () => {
          await validate();
          const result = await action();
          await hooks.afterFiles();
          await validate();
          return result;
        }
      );
    },
    attachments: async (_who, _ids, action) => {
      counts.sources++;
      const result = await action();
      await hooks.afterSources();
      return result;
    }
  });
  const validate = async () => {
    counts.validations++;
    await hooks.onValidate(counts.validations);
    if (!active) throw new Error('dispatch_stopped');
  };
  return {
    actor,
    ids,
    batch,
    validate,
    counts,
    hooks,
    artifacts,
    source,
    disk,
    db,
    stop: () => {
      active = false;
    },
    remove: () => artifacts.remove(actor.tenantId, ids[0]!)
  };
}
it('reads the real four owned artifacts inside one fresh policy interval and retains owner isolation', async () => {
  const w = await world();
  const values = await w.batch(w.actor, [...w.ids, w.ids[0]!], w.validate);
  expect(values.map((row) => row.artifactId)).toEqual(w.ids);
  expect(w.counts).toEqual({ files: 1, sources: 1, reads: 4, validations: 2 });
  await expect(w.batch({ ...w.actor, userId: newEntityId() }, w.ids, w.validate)).rejects.toThrow();
  await w.remove();
  await expect(w.batch(w.actor, w.ids, w.validate)).rejects.toThrow();
});
it('uses edits made before submission while retaining the exact stored original grant', async () => {
  const w = await world();
  await writeFile(w.disk, 'selected');
  const record = await w.artifacts.referenceOriginal({
    tenantId: w.actor.tenantId,
    createdBy: w.actor.userId,
    name: 'original.txt',
    mediaType: 'text/plain',
    content: await readFile(w.disk),
    seal: async () => 'isolated-grant'
  });
  await writeFile(w.disk, 'edited before sending');
  const updated = await readFile(w.disk);
  const digest = 'sha256:' + createHash('sha256').update(updated).digest('hex');
  expect(digest).not.toBe(record.digest);
  const prepared = await prepareAttachmentInput({
    attachment: await w.source.read(w.actor, record.id),
    protocol: 'openai.chat'
  });
  expect(JSON.parse(prepared.text)).toMatchObject({
    attachmentId: record.id,
    text: 'edited before sending',
    contentDigest: digest
  });
  const [current] = await w.batch(w.actor, [record.id, ...w.ids], w.validate);
  expect(current).toMatchObject({
    id: record.id,
    originalFile: true,
    digest,
    sizeBytes: updated.length
  });
  await expect(
    w.batch({ ...w.actor, userId: newEntityId() }, [record.id], w.validate)
  ).rejects.toThrow();
  w.hooks.afterSources = async () => {
    await w.db.query("UPDATE artifacts SET blob_key=blob_key||'-changed' WHERE id=?", [record.id]);
  };
  await expect(w.batch(w.actor, [record.id], w.validate)).rejects.toThrow();
});
it.each(['read', 'files', 'sources'] as const)(
  'rejects deletion of an earlier artifact during the %s boundary',
  async (phase) => {
    const w = await world();
    if (phase === 'read')
      w.hooks.afterRead = async (id) => {
        if (id === w.ids[1]) await w.remove();
      };
    else if (phase === 'files')
      w.hooks.afterFiles = async () => {
        await w.remove();
      };
    else
      w.hooks.afterSources = async () => {
        await w.remove();
      };
    await expect(w.batch(w.actor, w.ids, w.validate)).rejects.toThrow();
  }
);
it('retains the original file policy through the awaited source finalizer', async () => {
  const w = await world();
  w.hooks.afterSources = async () => {
    await w.db.query('UPDATE test_metadata_policy SET enabled=0');
  };
  await expect(w.batch(w.actor, w.ids, w.validate)).rejects.toThrow();
});
it('rejects a stopped dispatch after source finalizers', async () => {
  const w = await world();
  w.hooks.afterSources = async () => {
    w.stop();
  };
  await expect(w.batch(w.actor, w.ids, w.validate)).rejects.toThrow('dispatch_stopped');
});
it('rejects original byte facts changing while a later artifact is read', async () => {
  const w = await world();
  w.hooks.afterRead = async (id) => {
    if (id === w.ids[1])
      await w.db.query('UPDATE artifacts SET digest=? WHERE id=?', [
        'sha256:' + 'f'.repeat(64),
        w.ids[0]!
      ]);
  };
  await expect(w.batch(w.actor, w.ids, w.validate)).rejects.toThrow();
});

it('does not read metadata when the dispatch is already stopped', async () => {
  const w = await world();
  w.stop();
  await expect(w.batch(w.actor, w.ids, w.validate)).rejects.toThrow('dispatch_stopped');
  expect(w.counts).toEqual({ files: 0, sources: 0, reads: 0, validations: 1 });
});
it.each(['read', 'files'] as const)(
  'rejects a dispatch stopped during the %s boundary before returning any batch',
  async (phase) => {
    const w = await world();
    if (phase === 'read')
      w.hooks.afterRead = async () => {
        w.stop();
      };
    else
      w.hooks.afterFiles = async () => {
        w.stop();
      };
    await expect(w.batch(w.actor, w.ids, w.validate)).rejects.toThrow('dispatch_stopped');
  }
);
it.each(['artifact', 'policy'] as const)(
  'retains %s facts through the final awaited dispatch validation',
  async (kind) => {
    const w = await world();
    w.hooks.onValidate = async (count) => {
      if (count !== 2) return;
      if (kind === 'artifact') await w.remove();
      else await w.db.query('UPDATE test_metadata_policy SET enabled=0');
    };
    await expect(w.batch(w.actor, w.ids, w.validate)).rejects.toThrow();
  }
);
