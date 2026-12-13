import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  ArtifactService,
  FsBlobStore,
  artifactHandoffSnapshot,
  openSqliteArtifactMetaStore
} from '@keeco/artifacts';
import { openSqliteHandoffStore } from '@keeco/session';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { LocalArtifactHandoff } from '../apps/api/src/local-artifact-handoff.js';
import {
  createPersonalFileReadBoundary,
  isPersonalFileArtifact
} from '../apps/api/src/local-file-ownership.js';

it.each([false, true])(
  'preserves verified personal provenance and v1 continuation (legacy=%s)',
  async (legacy) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-file-provenance-'));
    const databases: SqliteDatabase[] = [];
    try {
      const boot = async (name: string) => {
        const db = await SqliteDatabase.open(join(root, name + '.sqlite'));
        databases.push(db);
        const meta = await openSqliteArtifactMetaStore(db);
        const artifacts = new ArtifactService(meta, new FsBlobStore(join(root, name)));
        const store = await openSqliteHandoffStore(db);
        const nodeId = newEntityId();
        const owner = {
          ...(await ensureTestLocalOwner(db)),
          pairingId: newEntityId(),
          grantId: newEntityId()
        };
        let allowed = true,
          oldWriter = legacy && name === 'a';
        const resources = artifacts.authorityHandoff!;
        const snapshot = resources.snapshot;
        resources.snapshot = async (...args) => {
          const current = await snapshot(...args);
          if (!oldWriter) return current;
          const d = JSON.parse(current);
          return JSON.stringify({
            version: 1,
            id: d.id,
            name: d.name,
            mediaType: d.mediaType,
            sizeBytes: d.sizeBytes,
            digest: d.digest,
            createdAt: d.createdAt,
            updatedAt: d.updatedAt,
            content: d.content
          });
        };
        const resourceGetter = vi
          .spyOn(artifacts, 'authorityHandoff', 'get')
          .mockReturnValue(resources);
        const read = createPersonalFileReadBoundary(
          artifacts,
          meta,
          async (_actor, validate, action) => {
            await validate();
            if (!allowed) throw new Error('files_read_denied');
            const result = await action();
            await validate();
            if (!allowed) throw new Error('files_read_denied');
            return result;
          }
        );
        const handoff = new LocalArtifactHandoff({
          store,
          artifacts,
          nodeId: () => nodeId,
          governance: { verify: async () => ({ allowed: true, policyRevision: 1 }) },
          authorizeSource: read
        });
        resourceGetter.mockRestore();
        return {
          db,
          meta,
          artifacts,
          store,
          nodeId,
          owner,
          handoff,
          read,
          upgrade: () => {
            oldWriter = false;
          },
          allow: (value: boolean) => {
            allowed = value;
          }
        };
      };
      const a = await boot('a'),
        b = await boot('b'),
        c = await boot('c');
      const original = (
        await a.artifacts.put({
          tenantId: a.owner.tenantId,
          createdBy: a.owner.userId,
          name: 'personal.txt',
          mediaType: 'text/plain',
          idempotencyKey: `document-host:${a.owner.userId}:${newEntityId()}`,
          content: (async function* () {
            yield Buffer.from('private original bytes');
          })()
        })
      ).record;
      const prepared = await a.handoff.prepare(a.owner, original.id, b.nodeId);
      a.upgrade();
      const retried = await a.handoff.prepare(a.owner, original.id, b.nodeId);
      expect(retried.record.transferId).toBe(prepared.record.transferId);
      expect(retried.record.manifest!.digest).toBe(prepared.record.manifest!.digest);
      expect(retried.snapshot).toBe(prepared.snapshot);
      const altered = JSON.stringify({
        ...JSON.parse(prepared.snapshot),
        personalSource: 'forged-personal-source'
      });
      await expect(b.handoff.stage(b.owner, prepared.record, altered)).rejects.toThrow();
      await b.handoff.stage(b.owner, prepared.record, prepared.snapshot);
      await expect(b.read(b.owner, original.id, async () => true)).rejects.toThrow();
      const sealed = await a.handoff.seal(prepared.record.transferId);
      await b.handoff.activate(b.owner, sealed.record, sealed.proof);
      await a.handoff.complete(sealed.record.transferId, sealed.proof);
      await b.handoff.complete(sealed.record.transferId, sealed.proof);
      const target = await b.artifacts.get(b.owner.tenantId, original.id);
      expect(target.id).toBe(original.id);
      expect(target.createdBy).toBe(b.owner.userId);
      if (legacy) {
        expect(await isPersonalFileArtifact(b.meta, b.owner, target)).toBe(false);
        const originalRead = await b.artifacts.open(b.owner.tenantId, original.id);
        const chunks: Uint8Array[] = [];
        for await (const chunk of originalRead.stream) chunks.push(chunk);
        expect(Buffer.concat(chunks).toString()).toBe('private original bytes');
        return;
      }
      expect(await isPersonalFileArtifact(b.meta, b.owner, target)).toBe(true);
      const snapshot = await b.read(b.owner, original.id, () =>
        b.artifacts.authorityHandoff!.snapshot(b.owner, original.id)
      );
      expect(artifactHandoffSnapshot(original.id, snapshot).bytes).toEqual(
        new Uint8Array(Buffer.from('private original bytes'))
      );
      b.allow(false);
      await expect(b.read(b.owner, original.id, async () => true)).rejects.toThrow(
        'files_read_denied'
      );
      await expect(b.handoff.prepare(b.owner, original.id, c.nodeId)).rejects.toThrow(
        'files_read_denied'
      );
      b.allow(true);
      const onward = await b.handoff.prepare(b.owner, original.id, c.nodeId);
      await c.handoff.stage(c.owner, onward.record, onward.snapshot);
      const nextSeal = await b.handoff.seal(onward.record.transferId);
      await c.handoff.activate(c.owner, nextSeal.record, nextSeal.proof);
      expect(await c.read(c.owner, original.id, async () => true)).toBe(true);
      const internal = (
        await c.artifacts.put({
          tenantId: c.owner.tenantId,
          createdBy: c.owner.userId,
          name: 'internal.bin',
          mediaType: 'application/octet-stream',
          content: (async function* () {
            yield Buffer.from('internal');
          })()
        })
      ).record;
      await expect(c.read(c.owner, internal.id, async () => true)).rejects.toThrow();
      await expect(c.handoff.prepare(c.owner, internal.id, a.nodeId)).rejects.toThrow();
    } finally {
      for (const db of databases.reverse()) await db.close();
      await rm(root, { recursive: true, force: true });
    }
  }
);

it('upgrades historical managed records once without making future recovery markers an ownership grant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-file-provenance-upgrade-'));
  let db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db);
    await legacyArtifactSchema(db);
    const managed = legacyRecord(owner, { recoveryPolicy: 'retire-on-interruption' });
    const ordinary = legacyRecord(owner, {});
    for (const [record, key] of [
      [managed, 'managed-import'],
      [ordinary, null]
    ] as const)
      await db.query(
        'INSERT INTO artifacts(id,tenant_id,idempotency_key,status,digest,blob_key,updated_at,record) VALUES(?,?,?,?,?,?,?,?)',
        [
          record.id,
          record.tenantId,
          key,
          record.status,
          record.digest,
          record.blobKey,
          Date.parse(record.updatedAt),
          JSON.stringify(record)
        ]
      );
    await db.query(
      'INSERT INTO artifact_handoff_staging(transfer_id,tenant_id,owner_user_id,artifact_id,digest,record) VALUES(?,?,?,?,?,?)',
      [newEntityId(), owner.tenantId, owner.userId, newEntityId(), 'sha256:x', '{}']
    );
    let meta = await openSqliteArtifactMetaStore(db);
    for (let opened = 0; opened < 2; opened += 1) {
      const after = (await meta.get(owner.tenantId, managed.id))!;
      expect(after).toEqual({
        ...managed,
        personalSource: 'personal-file-v1',
        createdAt: new Date(managed.createdAt),
        updatedAt: new Date(managed.updatedAt),
        deletedAt: null
      });
      expect(await isPersonalFileArtifact(meta, owner, after)).toBe(true);
      expect(await meta.findByIdempotencyKey(owner.tenantId, 'managed-import')).toEqual(after);
      const plain = (await meta.get(owner.tenantId, ordinary.id))!;
      expect(plain.personalSource).toBeUndefined();
      expect(await isPersonalFileArtifact(meta, owner, plain)).toBe(false);
      expect((await db.query('SELECT 1 FROM artifact_handoff_staging')).rows).toEqual([]);
      await db.close();
      db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
      meta = await openSqliteArtifactMetaStore(db);
    }
    const later = new ArtifactService(meta, new FsBlobStore(join(root, 'bytes')));
    const internal = (
      await later.put({
        tenantId: owner.tenantId,
        createdBy: owner.userId,
        name: 'internal.txt',
        mediaType: 'text/plain',
        recoveryPolicy: 'retire-on-interruption',
        content: (async function* () {
          yield Buffer.from('internal bytes');
        })()
      })
    ).record;
    expect(
      await isPersonalFileArtifact(meta, owner, (await meta.get(owner.tenantId, internal.id))!)
    ).toBe(false);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

function legacyRecord(
  owner: { tenantId: string; userId: string },
  extra: { recoveryPolicy?: 'retire-on-interruption' }
) {
  const digest = `sha256:${'a'.repeat(64)}`;
  return {
    id: newEntityId(),
    tenantId: owner.tenantId,
    name: 'legacy.txt',
    mediaType: 'text/plain',
    sizeBytes: 25,
    digest,
    status: 'available' as const,
    failureReason: null,
    ...extra,
    blobKey: `sha256/aa/aa/${'a'.repeat(64)}.blob`,
    createdBy: owner.userId,
    createdAt: '2025-01-02T03:04:05.006Z',
    updatedAt: '2025-01-02T03:04:05.789Z'
  };
}

/** The artifact schema as hosts stored it before the record moved into columns. */
async function legacyArtifactSchema(db: SqliteDatabase) {
  await db.migrate('artifacts', 1, [
    {
      sql: `CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, idempotency_key TEXT,
        status TEXT NOT NULL CHECK(status IN ('uploading','verifying','available','failed','deleted')),
        digest TEXT, blob_key TEXT, updated_at INTEGER NOT NULL, record TEXT NOT NULL CHECK(json_valid(record)),
        UNIQUE(tenant_id,idempotency_key))`
    },
    { sql: 'CREATE INDEX IF NOT EXISTS artifacts_digest_live ON artifacts(digest,status)' },
    { sql: 'CREATE INDEX IF NOT EXISTS artifacts_blob_live ON artifacts(blob_key,status)' },
    { sql: 'CREATE INDEX IF NOT EXISTS artifacts_interrupted ON artifacts(status,updated_at)' }
  ]);
  await db.migrate('artifact-authority-staging', 1, [
    {
      sql: `CREATE TABLE artifact_handoff_staging(
      transfer_id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,owner_user_id TEXT NOT NULL,artifact_id TEXT NOT NULL,
      digest TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)))`
    }
  ]);
  await db.migrate('artifact-handoff-publication', 1, [
    { sql: 'ALTER TABLE artifact_handoff_staging ADD COLUMN publication_id TEXT' }
  ]);
  await db.migrate('artifacts', 2, [
    {
      sql: "ALTER TABLE artifacts ADD COLUMN name TEXT GENERATED ALWAYS AS (json_extract(record,'$.name')) VIRTUAL"
    },
    {
      sql: "ALTER TABLE artifacts ADD COLUMN media_type TEXT GENERATED ALWAYS AS (json_extract(record,'$.mediaType')) VIRTUAL"
    },
    {
      sql: "ALTER TABLE artifacts ADD COLUMN size_bytes INTEGER GENERATED ALWAYS AS (json_extract(record,'$.sizeBytes')) VIRTUAL"
    },
    {
      sql: "ALTER TABLE artifacts ADD COLUMN created_by TEXT GENERATED ALWAYS AS (json_extract(record,'$.createdBy')) VIRTUAL"
    }
  ]);
}
