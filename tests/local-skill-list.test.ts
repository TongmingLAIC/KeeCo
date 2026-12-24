import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { newEntityId } from '@keeco/ids';
import { applySkillPublicationSchema } from '@keeco/local-schema';
import { SkillPublicationService, SqlSkillPublicationStore } from '@keeco/skills';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { createLocalSkillService } from '../apps/api/src/local-skills.js';
import { registerSkillRoutes } from '../apps/api/src/skill.js';

it('lists more skills than the database accepts waiting reads', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-skill-list-'));
  const db = await SqliteDatabase.open(join(root, 'state.sqlite'));
  const app = Fastify();
  try {
    const actor = { tenantId: newEntityId(), userId: newEntityId() };
    const artifacts = new ArtifactService(new InMemoryArtifactMetaStore(), new InMemoryBlobStore());
    const service = await createLocalSkillService(db, artifacts);
    await applySkillPublicationSchema(db);
    const count = 160;
    for (let index = 0; index < count; index += 1)
      await service.createFromInstruction({
        tenantId: actor.tenantId,
        actor: actor.userId,
        name: `技能 ${index}`,
        instruction: `核对第 ${index} 项。`
      });
    registerSkillRoutes(app, {
      service,
      publications: new SkillPublicationService(
        service,
        new SqlSkillPublicationStore(sqliteEngine(db))
      ),
      workspaceId: 'default',
      authorize: async () => true,
      resolveActor: () => actor
    });
    const listed = await app.inject('/api/v1/skill');
    expect(listed.statusCode, listed.body).toBe(200);
    const rows = listed.json<{ data: { name: string; latestPublicationDigest?: string }[] }>().data;
    expect(new Set(rows.map((row) => row.name)).size).toBe(count);
    expect(rows.every((row) => row.latestPublicationDigest)).toBe(true);
  } finally {
    await app.close();
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
