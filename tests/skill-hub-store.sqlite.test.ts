import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { type HubAcquisitionRecord, type HubSkillUseFacts } from '@keeco/skills';
import { openSqliteSkillHubStore } from './helpers/local-stores.js';

const digest = `sha256:${'a'.repeat(64)}`;

function acquisition(tenantId: string, createdAt: string): HubAcquisitionRecord {
  return {
    id: newEntityId(),
    token: newEntityId(),
    tenantId,
    actorUserId: newEntityId(),
    sourceKey: 'community',
    remoteAssetId: newEntityId(),
    requestedVersion: '1',
    actualVersion: '1',
    archiveDigest: digest,
    declaredDigest: null,
    previewManifestDigest: null,
    manifestDigest: null,
    entryContentDigest: null,
    sourceKind: 'archive',
    sourceUrl: null,
    finalUrl: null,
    fetchedAt: createdAt,
    inspectionVersion: 1,
    findings: [{ code: 'note', severity: 'info', message: 'kept' }],
    status: 'installed',
    failure: null,
    installable: true,
    localSkillId: newEntityId(),
    localRevisionId: newEntityId(),
    publicationDigest: null,
    createdAt,
    updatedAt: createdAt
  };
}

it('keeps checkpointed hub receipts and use facts as rows, and serves them by tenant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-skill-hub-store-'));
  const db = await SqliteDatabase.open(join(root, 'keeco.sqlite3'));
  try {
    const legacy = acquisition('personal', '2026-01-01T00:00:00.000Z');
    const fact: HubSkillUseFacts = {
      id: newEntityId(),
      tenantId: 'personal',
      principalUserId: legacy.actorUserId,
      sessionId: newEntityId(),
      inputId: null,
      runId: null,
      callId: null,
      skillId: legacy.localSkillId!,
      revisionId: legacy.localRevisionId,
      publicationDigest: null,
      entryContentDigest: null,
      referenceDigests: [digest],
      useKind: 'read',
      dedupeKey: 'read-1',
      createdAt: '2026-01-02T00:00:00.000Z'
    };
    await db.migrate('skill-hub', 1, [
      {
        sql: 'CREATE TABLE skill_hub_state(tenant_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, state TEXT NOT NULL)'
      }
    ]);
    await db.query('INSERT INTO skill_hub_state VALUES(?,1,?)', [
      'personal',
      JSON.stringify({ acquisitions: [legacy], useFacts: [fact] })
    ]);
    await openSqliteSkillHubStore(db);
    const store = await openSqliteSkillHubStore(db);

    const { publishSource: _absent, ...stored } = legacy;
    expect(await store.getAcquisition('personal', legacy.id)).toEqual(stored);
    expect(await store.getAcquisition('other', legacy.id)).toBeNull();
    expect(await store.findInstalledByLocalSkill('personal', legacy.localSkillId!)).toEqual(stored);
    expect(await store.listUseFacts('personal', { skillId: fact.skillId })).toEqual([fact]);
    expect(await store.insertUseFact({ ...fact, id: newEntityId() })).toBe('replayed');

    const later = acquisition('personal', '2026-01-03T00:00:00.000Z');
    expect(await store.insertAcquisition(later)).toBe('created');
    expect(await store.insertAcquisition({ ...later, id: newEntityId() })).toBe('conflict');
    expect(
      (await store.listAcquisitions('personal', { status: 'installed' })).map((row) => row.id)
    ).toEqual([later.id, legacy.id]);
    expect(
      (
        await store.listAcquisitions('personal', {
          before: { createdAt: later.createdAt, id: later.id }
        })
      ).map((row) => row.id)
    ).toEqual([legacy.id]);

    expect(
      await store.transitionAcquisition('personal', later.id, ['confirming'], { status: 'failed' })
    ).toBeNull();
    const failed = await store.transitionAcquisition('personal', later.id, ['installed'], {
      status: 'failed',
      installable: false,
      failure: { code: 'hub_import_failed', message: 'x' }
    });
    expect(failed).toMatchObject({
      status: 'failed',
      installable: false,
      failure: { code: 'hub_import_failed', message: 'x' }
    });
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
