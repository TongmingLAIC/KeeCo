import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { resolvePersonalDataRoot, SqliteDatabase } from '@keeco/storage/local';
import { ArtifactService, InMemoryBlobStore, openSqliteArtifactMetaStore } from '@keeco/artifacts';
import { SqliteRunStore } from '@keeco/agent-runtime';
import {
  compositionArtifactVerifier,
  cordisHost,
  executionCompositionScope,
  lockProfile,
  openSqliteCompositionPublicationStore,
  resolveProfile,
  type CompositionOwnerClaim,
  type LockedProfile,
  type SqlCompositionPublicationStore
} from '@keeco/plugins';

/**
 * T10 composition publications over the single SQLite owner — sources only,
 * never executed during development (write-only until A05's unified isolated
 * verification). Everything lives in a fresh OS-temp database; no PostgreSQL,
 * no daily services, no real credentials.
 *
 * Mirrors the PostgreSQL store's semantics (tests/plugin-publication.pg.test.ts)
 * on the local owner: identical-bytes save is idempotent, claim fences
 * increment only from released, the owner role is immutable, publish is a
 * generation CAS that demands ready owners, and an active worker owner is only
 * released when Runs are known unbound or a live replacement worker exists.
 */

const stage = async (
  artifacts: ArtifactService,
  tenantId: string,
  content: string
): Promise<{ artifactId: string; digest: string }> => {
  const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  const { record } = await artifacts.put({
    tenantId,
    name: 'plugin-package',
    mediaType: 'application/octet-stream',
    content: (async function* () {
      yield Buffer.from(content);
    })(),
    createdBy: 'test',
    expectedDigest: digest
  });
  return { artifactId: record.id, digest };
};

describe('sqlite composition publication store', () => {
  let directory: string;
  let database: SqliteDatabase;
  let artifacts: ArtifactService;
  let store: SqlCompositionPublicationStore;
  let other: SqlCompositionPublicationStore;
  let revision: LockedProfile;
  const scope = executionCompositionScope('tenant-local', 'workspace');
  const verifierOf = () => compositionArtifactVerifier(artifacts);

  const lockedRevision = async (
    version: string,
    pinned: { artifactId: string; digest: string }
  ): Promise<LockedProfile> => {
    const profile = resolveProfile(
      [
        {
          id: scope,
          version,
          peers: cordisHost,
          entries: [{ id: 'test-plugin', name: '@test/plugin' }]
        }
      ],
      cordisHost
    );
    return lockProfile(
      { ...profile, deployment: { apiEntryIds: ['test-plugin'], workerEntryIds: ['test-plugin'] } },
      [{ name: '@test/plugin', version, tenantId: scope, ...pinned }]
    );
  };

  afterAll(async () => {
    await database?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('saves idempotently, claims with fences, publishes as a generation CAS', async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-local-pub-'));
    database = await SqliteDatabase.open(resolvePersonalDataRoot(directory).databaseFile);
    const meta = await openSqliteArtifactMetaStore(database);
    artifacts = new ArtifactService(meta, new InMemoryBlobStore());
    store = await openSqliteCompositionPublicationStore(database);
    other = await openSqliteCompositionPublicationStore(database);

    const artifact = await stage(artifacts, scope, 'version-one');
    revision = await lockedRevision('1.0.0', artifact);

    await store.save(revision);
    // Identical bytes are idempotent, not a collision.
    await expect(store.save(revision)).resolves.toBeUndefined();
    expect(await store.get(revision.publicationId)).not.toBeNull();
    expect(await store.savedAt(revision.publicationId)).toBeTypeOf('string');

    const headBefore = await store.head(scope);
    expect(headBefore.generation).toBe(0);
    expect(headBefore.publicationId).toBeNull();

    // An unknown publication cannot be claimed; the message names the fact.
    await expect(
      store.claim(scope, 'pub-unknown', 'owner-1', new Date(), 60_000, 'api')
    ).rejects.toThrow(/Unknown composition publication/);

    const apiOwner = await store.claim(
      scope,
      revision.publicationId,
      'owner-api',
      new Date(),
      60_000,
      'api'
    );
    expect(apiOwner.role).toBe('api');
    expect(apiOwner.fence).toBe(1);
    expect(await store.ready(apiOwner, new Date())).toBe(true);
    // Leases are judged by the database clock, never the caller's.
    expect(await store.isReady(apiOwner, new Date('2099-01-01T00:00:00.000Z'))).toBe(true);
    // The owner role is immutable across fences and re-claims.
    await expect(
      store.claim(scope, revision.publicationId, 'owner-api', new Date(), 60_000, 'worker')
    ).rejects.toThrow(/role/i);

    const workerOwner = await store.claim(
      scope,
      revision.publicationId,
      'owner-worker',
      new Date(),
      60_000,
      'worker'
    );
    expect(await store.ready(workerOwner, new Date())).toBe(true);

    const head = await store.publish(scope, 0, revision.publicationId, verifierOf(), apiOwner);
    expect(head?.generation).toBe(1);
    expect(head?.publicationId).toBe(revision.publicationId);

    // Stale generation expectation ⇒ CAS miss (null), never a silent bump.
    expect(
      await other.publish(scope, 0, revision.publicationId, verifierOf(), apiOwner)
    ).toBeNull();
    expect((await other.head(scope)).generation).toBe(1);
  });

  it('holds an active worker while bound Runs have no live replacement worker', async () => {
    // A publication of its own: the previous case leaves its owners active on
    // `revision`, and a live worker on the SAME publication legitimately IS a
    // replacement — the "no replacement" half of this case must not inherit it.
    const isolated = await lockedRevision(
      '1.1.0',
      await stage(artifacts, scope, 'version-one-one')
    );
    await store.save(isolated);
    await SqliteRunStore.open(database);
    const now = new Date().toISOString();
    await database.query(
      `INSERT INTO agent_runs (id, tenant_id, workspace_id, authority, idempotency_key,
         idempotency_digest, status, input, budget, usage, lease_generation, barrier, driver_state,
         composition_publication_id, composition_generation, composition_scope, created_at, updated_at)
       VALUES ('bound-run', 'tenant-local', 'workspace', 'test', 'bound', 'bound', 'running',
         '{}', '{}', '{}', 0, '{}', '{}', ?, 1, ?, ?, ?)`,
      [isolated.publicationId, scope, now, now]
    );
    const claimWorker = (ownerId: string): Promise<CompositionOwnerClaim> =>
      store.claim(scope, isolated.publicationId, ownerId, new Date(), 60_000, 'worker');

    const worker1 = await claimWorker('owner-worker-1');
    expect(await store.ready(worker1, new Date())).toBe(true);
    expect(await store.beginRelease(worker1, new Date())).toBe(false);

    const worker2 = await claimWorker('owner-worker-2');
    expect(await store.ready(worker2, new Date())).toBe(true);
    // A live replacement worker on the same publication unlocks the release.
    expect(await store.beginRelease(worker1, new Date())).toBe(true);
    expect(await store.released(worker1, new Date())).toBe(true);

    await database.query(`UPDATE agent_runs SET status = 'completed' WHERE id = 'bound-run'`);
    const worker3 = await claimWorker('owner-worker-3');
    expect(await store.ready(worker3, new Date())).toBe(true);
    expect(await store.beginRelease(worker2, new Date())).toBe(true);
    expect(await store.released(worker2, new Date())).toBe(true);
    // With no bound Run left, the last worker releases without a replacement.
    expect(await store.beginRelease(worker3, new Date())).toBe(true);
    expect(await store.released(worker3, new Date())).toBe(true);
  });
});
