import { itWithExternalScanner as it } from './helpers/real-external-scanner.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect } from 'vitest';
import * as store from '@keeco/plugin-platform/resources';
import { SqliteDatabase } from '@keeco/storage';
import { ArtifactService, FsBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { newEntityId } from '@keeco/ids';

it('publishes only after a persisted real scan, protects quarantine bytes and retains identical receipts on replay', async () => {
  expect(store).toHaveProperty('ExternalPublicationService');
  const root = await mkdtemp(join(tmpdir(), 'keeco-external-source-'));
  const db = await SqliteDatabase.open(join(root, 'store.sqlite'));
  let service: store.ExternalPublicationService | undefined;
  try {
    const catalog = await store.openSqliteAppStoreCatalog(db);
    const state = await store.openSqliteExternalPublicationStore(db);
    const meta = await openSqliteArtifactMetaStore(db);
    const artifacts = new ArtifactService(
      meta,
      new FsBlobStore(join(root, 'bytes')),
      undefined,
      undefined,
      state
    );
    const box = new SecretsBox({ masterKey: generateMasterKey() });
    service = new store.ExternalPublicationService(
      catalog,
      state,
      artifacts,
      new store.ExternalContentScanner({
        toolDirectory: resolve('.local/app-store-scanner/tools'),
        tempDirectory: root
      }),
      {
        authorize: async () => true,
        cipher: {
          seal: async (bytes, aad) =>
            Buffer.from(box.encrypt(Buffer.from(bytes).toString('base64'), aad)),
          open: async (bytes, aad) =>
            Buffer.from(box.decrypt(Buffer.from(bytes).toString(), aad), 'base64')
        }
      }
    );
    const owner = { kind: 'local-owner' as const, id: newEntityId() };
    const actor = {
      owner,
      uploader: owner,
      scope: { tenantId: newEntityId(), userId: newEntityId() }
    };
    const input = {
      idempotencyKey: 'real-source-one',
      files: [
        {
          path: 'plugin.json',
          content: Buffer.from(
            JSON.stringify({
              $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
              name: 'summary',
              version: '1.0.0'
            })
          )
        },
        {
          path: 'skills/summary/SKILL.md',
          content: Buffer.from(
            '---\nname: summary\ndescription: Summarize text\n---\nSummarize supplied text.\n'
          )
        }
      ],
      components: [
        {
          entryPath: 'skills/summary/SKILL.md',
          name: 'Summary',
          summary: '',
          publisherName: 'User supplied label',
          label: '1.0.0'
        }
      ]
    };
    // Legacy account references must never become valid source entity IDs.
    await expect(
      service.submit(actor, { ...input, sourceId: 'acct:usr_0123456789abcdef01234567' })
    ).rejects.toMatchObject({ code: 'app_store_invalid' });
    const queued = await service.submit(actor, input);
    expect(queued.status).toBe('queued');
    expect(queued.retainedFiles).toBe(2);
    expect((await catalog.listItems(owner, 'skill')).filter((i) => i.head.versionId)).toEqual([]);
    await service.runOnce();
    const done = await service.detail(owner, queued.id);
    expect(done.status).toBe('published');
    expect(done.scan?.status).toBe('passed');
    expect(done.scan?.checks.source.status).toBe('external-required');
    expect(done.provenance).toEqual({
      source: 'external-upload-v1',
      signature: 'absent',
      verified: 'received-from-authenticated-uploader'
    });
    const component = done.components[0]!;
    const item = await catalog.getItem(owner, component.itemId!);
    expect(item?.kind).toBe('skill');
    expect(item?.visibility).toBe('owner');
    const outsider = { kind: 'local-owner' as const, id: newEntityId() };
    expect(await catalog.getItem(outsider, component.itemId!)).toBeNull();
    expect(await artifacts.list(actor.scope.tenantId)).toEqual([]);
    const job = await state.get(queued.id);
    const rows = await artifacts.list(job!.definition.artifactPartitionId);
    expect(rows).toHaveLength(2);
    expect(
      await state.retained({
        tenantId: rows[0]!.tenantId,
        artifactId: rows[0]!.id,
        digest: rows[0]!.digest,
        blobKey: rows[0]!.blobKey
      })
    ).toBe(true);
    const replay = await service.submit(actor, input);
    expect(replay).toEqual(done);
    await expect(service.submit(actor, { ...input, visibility: 'public' })).rejects.toMatchObject({
      code: 'app_store_idempotency_conflict'
    });
    await catalog.withdraw(owner, item!.id, item!.head.revision);
    await service.submit(actor, input);
    expect((await catalog.getItem(owner, item!.id))?.head.versionId).toBeNull();
  } finally {
    await service?.dispose();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
