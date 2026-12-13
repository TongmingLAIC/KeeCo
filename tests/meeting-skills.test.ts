import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage/local';
import { InMemorySessionStore } from '@keeco/session';
import { Context } from '@keeco/cordis';
import { InMemorySkillStore, SkillService, upsertInstructionSkill } from '@keeco/skills';
import { newEntityId } from '@keeco/ids';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import {
  createMeetingPlugin,
  type MeetingStore,
  meetingSkillDefinitions,
  MEETING_SKILL_ACTOR
} from '../packages/plugins/src/modules/meeting/index.js';
import { createSqliteMeetingStore } from './helpers/local-stores.js';
let root: string;
let db: SqliteDatabase;
let store: MeetingStore;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-meeting-bundled-skills-'));
  db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  await ensureTestLocalOwner(db);
  store = await createSqliteMeetingStore(db);
});
afterEach(async () => {
  await db?.close();
  if (root) await rm(root, { recursive: true, force: true });
});
function meetingPlugin(service: SkillService, definitions = meetingSkillDefinitions) {
  return createMeetingPlugin({
    store,
    sessions: new InMemorySessionStore(),
    verifyAudio: async () => undefined,
    skills: service,
    skillDefinitions: definitions
  });
}
it('adopts the existing standalone catalog without changing skill IDs or pinned revisions', async () => {
  const service = new SkillService(new InMemorySkillStore());
  const tenantId = newEntityId();
  const previous = await Promise.all(
    meetingSkillDefinitions.map((definition) =>
      upsertInstructionSkill(service, {
        tenantId,
        actor: 'system:meeting-skills',
        ...definition
      })
    )
  );
  const ctx = new Context();
  const plugin = meetingPlugin(service);
  expect(plugin.name).toBe('keeco-meeting');
  const fiber = ctx.plugin(plugin);
  await fiber;
  try {
    expect(ctx.meeting).toBeDefined();
    await ctx.meetingSkills.ensure(tenantId);
    for (const original of previous) {
      const current = await service.getSkill(tenantId, { key: original.key });
      expect(current.id).toBe(original.id);
      expect(current.latestRevisionId).toBe(original.latestRevisionId);
    }
    expect(await service.listSkills(tenantId)).toHaveLength(4);
  } finally {
    await fiber.dispose();
  }
});
it('publishes the shipped skill bytes once and retains old revisions after an application update', async () => {
  const service = new SkillService(new InMemorySkillStore()),
    tenantId = newEntityId();
  const ctx = new Context();
  const first = ctx.plugin(meetingPlugin(service));
  const fibers = [first];
  await first;
  try {
    await Promise.all([ctx.meetingSkills.ensure(tenantId), ctx.meetingSkills.ensure(tenantId)]);
    const initial = await service.listSkills(tenantId);
    expect(initial).toHaveLength(4);
    const original = initial.find((skill) => skill.key === meetingSkillDefinitions[0]!.key)!;
    expect(original.createdBy).toBe(MEETING_SKILL_ACTOR);
    const bytes = (await service.readInstruction(tenantId, original.latestRevisionId!)).text;
    expect(bytes).toBe(meetingSkillDefinitions[0]!.instruction);
    expect(
      (await service.getRevision(tenantId, original.latestRevisionId!)).manifest
    ).toMatchObject({ pluginKeys: ['keeco-meeting'] });
    const catalog = ctx.meetingSkills;
    await first.dispose();
    await expect(catalog.ensure(tenantId)).rejects.toThrow('停用');
    const updated = ctx.plugin(
      meetingPlugin(
        service,
        meetingSkillDefinitions.map((skill, i) =>
          i
            ? skill
            : { ...skill, version: '1.0.1', instruction: skill.instruction + '\n核验新增边界。' }
        )
      )
    );
    fibers.push(updated);
    await updated;
    await ctx.meetingSkills.ensure(tenantId);
    const next = await service.getSkill(tenantId, { id: original.id });
    expect(next.latestRevisionNumber).toBe(2);
    expect(next.latestRevisionId).not.toBe(original.latestRevisionId);
    expect((await service.readInstruction(tenantId, original.latestRevisionId!)).text).toBe(bytes);
    await ctx.meetingSkills.ensure(tenantId);
    expect((await service.getSkill(tenantId, { id: original.id })).latestRevisionId).toBe(
      next.latestRevisionId
    );
  } finally {
    await Promise.all(fibers.map((fiber) => fiber.dispose()));
  }
});
it('does not resurrect revoked or archived skills or overwrite a user-owned key', async () => {
  const service = new SkillService(new InMemorySkillStore()),
    tenantId = newEntityId();
  const user = await service.createFromInstruction({
    tenantId,
    actor: newEntityId(),
    key: meetingSkillDefinitions[0]!.key,
    name: '用户保留',
    instruction: '用户内容'
  });
  const ctx = new Context();
  const fiber = ctx.plugin(meetingPlugin(service));
  const fibers = [fiber];
  await fiber;
  try {
    await ctx.meetingSkills.ensure(tenantId);
    const skills = await service.listSkills(tenantId);
    const archived = skills.find((skill) => skill.key === meetingSkillDefinitions[1]!.key)!;
    const revoked = skills.find((skill) => skill.key === meetingSkillDefinitions[2]!.key)!;
    await service.archiveSkill(tenantId, archived.id);
    await service.revokeRevision({
      tenantId,
      revisionId: revoked.latestRevisionId!,
      actor: newEntityId(),
      reasonCode: 'test-withdrawn'
    });
    await ctx.meetingSkills.ensure(tenantId);
    expect((await service.getSkill(tenantId, { id: archived.id })).status).toBe('archived');
    expect((await service.getSkill(tenantId, { id: revoked.id })).latestRevisionRevoked).toBe(true);
    expect((await service.readInstruction(tenantId, user.latestRevisionId!)).text).toBe('用户内容');
  } finally {
    await Promise.all(fibers.map((fiber) => fiber.dispose()));
  }
});

it('materializes only after read authorization and withholds results if access is revoked during preparation', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerSkillRoutes } = await import('../apps/api/src/skill.js');
  const service = new SkillService(new InMemorySkillStore());
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const ctx = new Context();
  const fiber = ctx.plugin(meetingPlugin(service));
  await fiber;
  let signedIn = false,
    allowed = true,
    withdraw = false,
    preparations = 0;
  const app = Fastify();
  registerSkillRoutes(app, {
    service,
    resolveActor: () => (signedIn ? actor : null),
    authorize: async () => allowed,
    prepareCatalog: async (tenantId) => {
      preparations += 1;
      await ctx.meetingSkills.ensure(tenantId);
      if (withdraw) allowed = false;
    }
  });
  try {
    expect((await app.inject('/api/v1/skill')).statusCode).toBe(401);
    signedIn = true;
    allowed = false;
    expect((await app.inject('/api/v1/skill')).statusCode).toBe(401);
    expect(preparations).toBe(0);
    expect(await service.listSkills(actor.tenantId)).toEqual([]);
    allowed = true;
    withdraw = true;
    expect((await app.inject('/api/v1/skill')).statusCode).toBe(401);
    expect(preparations).toBe(1);
    allowed = true;
    withdraw = false;
    const visible = await app.inject('/api/v1/skill');
    expect(visible.statusCode).toBe(200);
    expect(visible.json().data).toHaveLength(4);
  } finally {
    await app.close();
    await fiber.dispose();
  }
});
