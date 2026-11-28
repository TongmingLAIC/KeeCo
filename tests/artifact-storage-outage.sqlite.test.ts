import { mkdtemp, readFile, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ArtifactService, FsBlobStore, SqliteArtifactMetaStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';

it('keeps published bytes through an offline startup and collects them after explicit removal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-artifact-outage-'));
  const databaseFile = join(root, 'owner.sqlite');
  const objects = join(root, 'attachments');
  const offline = join(root, 'detached-attachments');
  const tenantId = newEntityId();
  const bytes = Buffer.from('only copy of the published attachment');
  let db = await SqliteDatabase.open(databaseFile);
  async function openService() {
    const meta = new SqliteArtifactMetaStore(db);
    await meta.initialize();
    return new ArtifactService(meta, new FsBlobStore(objects));
  }
  async function bootMaintenance(service: ArtifactService) {
    await service.reconcile({ limit: 500, preserveMissingPublishedBytes: true });
    await service.collectGarbage({ limit: 500 });
  }
  let service = await openService();
  try {
    const { record } = await service.put({
      tenantId,
      createdBy: newEntityId(),
      name: 'notes.txt',
      mediaType: 'text/plain',
      content: (async function* () {
        yield bytes;
      })()
    });
    const key = record.blobKey!;
    await service.close();
    await db.close();
    await rename(objects, offline);

    db = await SqliteDatabase.open(databaseFile);
    service = await openService();
    await bootMaintenance(service);
    await bootMaintenance(service);
    await expect(service.get(tenantId, record.id)).resolves.toMatchObject({
      status: 'available',
      blobKey: key
    });
    await expect(service.open(tenantId, record.id)).rejects.toMatchObject({ code: 'ENOENT' });
    await service.close();
    await db.close();

    await rename(offline, objects);
    db = await SqliteDatabase.open(databaseFile);
    service = await openService();
    expect(await readFile(join(objects, key))).toEqual(bytes);
    await bootMaintenance(service);
    const { stream } = await service.open(tenantId, record.id);
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(bytes);

    await service.remove(tenantId, record.id);
    await service.collectGarbage();
    await expect(readFile(join(objects, key))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    await service.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
