import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  ArtifactService,
  FsBlobStore,
  SqliteArtifactMetaStore,
  SqliteArtifactReferenceIndex
} from '@keeco/artifacts';
import { SqliteDatabase } from '@keeco/storage';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

it.each(['orphan scan', 'remove duplicate'])(
  'preserves bytes retained by artifact ID after restart during %s',
  async (operation) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-pinned-artifact-'));
    const path = join(root, 'owner.sqlite');
    const objects = join(root, 'attachments');
    let db = await SqliteDatabase.open(path);
    const openService = (database: SqliteDatabase) => {
      const meta = new SqliteArtifactMetaStore(database);
      const pins = new SqliteArtifactReferenceIndex(database);
      return {
        pins,
        meta,
        service: new ArtifactService(meta, new FsBlobStore(objects), undefined, undefined, pins)
      };
    };
    let active = openService(db);
    try {
      const owner = await ensureTestLocalOwner(db);
      const { pins, meta, service } = active;
      await meta.initialize();
      await pins.initialize();
      const body = Buffer.from('only retained copy');
      const upload = (name: string) =>
        service.put({
          tenantId: owner.tenantId,
          createdBy: owner.userId,
          name,
          mediaType: 'text/plain',
          content: (async function* () {
            yield body;
          })()
        });
      const { record } = await upload('original.txt');
      expect(record.blobKey).toBeTruthy();
      const physical = join(objects, record.blobKey!);
      const duplicate =
        operation === 'remove duplicate' ? (await upload('duplicate.txt')).record : null;
      if (duplicate) expect(duplicate.blobKey).toBe(record.blobKey);
      await pins.retain({
        tenantId: owner.tenantId,
        artifactId: record.id,
        digest: null,
        blobKey: null,
        referenceId: 'session:attachment',
        owner: 'session'
      });
      const deleted = await service.remove(owner.tenantId, record.id);
      expect(deleted).toMatchObject({ status: 'deleted', blobKey: record.blobKey });
      expect(await readFile(physical)).toEqual(body);
      await service.close();
      await db.close();
      db = await SqliteDatabase.open(path);
      active = openService(db);
      expect(await active.pins.list(owner.tenantId, record.id)).toMatchObject([
        { referenceId: 'session:attachment', digest: null, blobKey: null }
      ]);
      if (duplicate) await active.service.remove(owner.tenantId, duplicate.id);
      else await active.service.collectGarbage();
      expect(await readFile(physical)).toEqual(body);
      await active.service.collectGarbage();
      expect(await readFile(physical)).toEqual(body);
      expect(await active.pins.release(owner.tenantId, 'session:attachment')).toBe(true);
      await active.service.collectGarbage();
      await expect(readFile(physical)).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await active.service.get(owner.tenantId, record.id)).blobKey).toBeNull();
    } finally {
      await active.service.close();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);
