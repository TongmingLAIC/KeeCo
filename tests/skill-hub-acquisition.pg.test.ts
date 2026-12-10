import { dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  SqlSkillHubStore,
  SqlSkillStore,
  SkillService,
  SkillHubAcquisitionService,
  hubArchiveDigest,
  type HubArtifactSink,
  type HubFilesystemView,
  type SkillHubClient,
  type SkillPublicationService
} from '@keeco/skills';
import { zipFromParts } from '../packages/plugins/src/modules/office/kernel/src/zip.js';

const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const tenantId = 'local';
const remoteAssetId = '0196e5f0-9abc-7abc-8def-0123456789ab';

async function fixture() {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing PG test configuration');
  const schema = 'hub_confirm_' + randomBytes(8).toString('hex');
  const pool = createPool({ ...config.database, schema, maxConnections: 4 }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  const skills = new SkillService(new SqlSkillStore(postgresEngine(pool, { detached: true })));
  const store = new SqlSkillHubStore(postgresIsolatedEngine(pool));
  const versions = new Map(
    ['1', '2'].map((version) => {
      const text = `---\nname: safe-skill\ndescription: Safe fixture\n---\nVersion ${version}\n`;
      return [version, zipFromParts({ 'safe-skill/SKILL.md': new TextEncoder().encode(text) })];
    })
  );
  const hub = {
    async filesystem(_source: string, _asset: string, version: string): Promise<HubFilesystemView> {
      const bytes = versions.get(version)!;
      return {
        sourceKey: 'community',
        remoteAssetId,
        version,
        entryPath: 'safe-skill/SKILL.md',
        metadata: {},
        originUrl: null,
        files: [],
        download: {
          kind: 'archive',
          url: '',
          digest: hubArchiveDigest(bytes),
          bytes: bytes.length
        },
        fetchedAt: new Date().toISOString(),
        stale: false
      };
    },
    async packageArchive(_source: string, _asset: string, version: string) {
      const bytes = versions.get(version)!;
      return {
        bytes,
        digest: hubArchiveDigest(bytes),
        version,
        etag: null,
        sourceKind: 'archive',
        finalUrl: 'https://hub.example/pkg',
        integrity: 'snapshot',
        redirectHops: 0
      };
    },
    verifyDeclared(download: { digest: string }, filesystem: HubFilesystemView) {
      if (download.digest !== filesystem.download.digest) throw new Error('digest mismatch');
    }
  } as unknown as SkillHubClient;
  const sink: HubArtifactSink = {
    async put(input) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of input.content) chunks.push(chunk);
      return {
        record: {
          id: newEntityId(),
          digest: input.expectedDigest!,
          sizeBytes: chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
        },
        replayed: false
      };
    },
    async remove() {}
  };
  const publications = {
    async capture(_tenant: string, revisionId: string) {
      return { revisionDigest: hubArchiveDigest(new TextEncoder().encode(revisionId)) };
    },
    async resolve() {
      return {};
    }
  } as unknown as SkillPublicationService;
  const service = new SkillHubAcquisitionService(hub, skills, sink, publications, store);
  const install = async (version: string, actorUserId: string) => {
    const preview = await service.preview({
      tenantId,
      actorUserId,
      sourceKey: 'community',
      remoteAssetId,
      version
    });
    return service.confirm({ tenantId, actorUserId, acquisitionId: preview.record.id });
  };
  return { pool, skills, store, service, install };
}

describePg('Skill Hub acquisition PostgreSQL constraints and lifecycle', () => {
  it('two actors concurrently install one fingerprint without violating the partial unique index', async () => {
    const f = await fixture();
    const receipts = await Promise.all([
      f.install('1', 'first-user'),
      f.install('1', 'second-user')
    ]);
    expect(receipts.map((item) => item.status).sort()).toEqual(['installed', 'linked']);
    expect(new Set(receipts.map((item) => item.localRevisionId)).size).toBe(1);
    expect(
      (
        await f.pool.query(
          "SELECT count(*)::int AS n FROM skill_hub_acquisitions WHERE status='installed'"
        )
      ).rows[0].n
    ).toBe(1);
    for (const receipt of receipts) {
      expect((await f.store.getAcquisition(tenantId, receipt.id))?.declaredDigest).toBe(
        receipt.archiveDigest
      );
      expect((await f.store.getAcquisition(tenantId, receipt.id))?.previewManifestDigest).toBe(
        receipt.manifestDigest
      );
    }
  });

  it('v1 → v2 → v1 links history, restores archive and preserves latest v2', async () => {
    const f = await fixture();
    const first = await f.install('1', 'first-user');
    const second = await f.install('2', 'first-user');
    await f.skills.archiveSkill(tenantId, first.localSkillId!);
    const again = await f.install('1', 'second-user');
    expect(again.status).toBe('linked');
    expect(again.localRevisionId).toBe(first.localRevisionId);
    const skill = await f.skills.getSkill(tenantId, { id: first.localSkillId! });
    expect(skill.status).toBe('active');
    expect(skill.latestRevisionId).toBe(second.localRevisionId);
    expect(await f.skills.listRevisions(tenantId, skill.id)).toHaveLength(2);
  });

  it('filters use facts by owner before SQL LIMIT and preserves complete paginated catalogs', async () => {
    const f = await fixture();
    for (let index = 0; index < 205; index += 1)
      await f.skills.createSkill({
        tenantId,
        key: `skill-${index}`,
        name: `Skill ${index}`,
        actor: 'owner'
      });
    const all = await f.skills.listSkills(tenantId);
    expect(all).toHaveLength(205);
    for (const principalUserId of ['owner', 'other'])
      await f.service.recordUse({
        tenantId,
        principalUserId,
        skillId: all[0]!.id,
        useKind: 'discovered',
        dedupeKey: principalUserId
      });
    expect(
      await f.store.listUseFacts(tenantId, { principalUserId: 'owner', limit: 1 })
    ).toMatchObject([{ principalUserId: 'owner' }]);
    await expect(
      f.service.recordUse({
        tenantId: 'another',
        principalUserId: 'owner',
        skillId: all[0]!.id,
        useKind: 'discovered',
        dedupeKey: 'wrong'
      })
    ).rejects.toMatchObject({ code: 'skill_not_found' });
  });
});
