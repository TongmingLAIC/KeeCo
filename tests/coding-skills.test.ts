import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { InMemorySkillStore, SkillService } from '@keeco/skills';
import { newEntityId } from '@keeco/ids';
import { lookupInstalledSkill } from '@keeco/contracts';
import { skillAuthorityOf } from '@keeco/execution-plane';
import { makeAuthority, PRINCIPAL, submit } from './execution-binding/fixtures.js';
import { installedSkillCatalog } from '../apps/api/src/installed-skill-catalog.js';
import { installedSessionSkillProvider } from '../apps/api/src/session-skill-providers.js';
import {
  createCodingPlugin,
  codingSkillDefinitions,
  CODING_SKILL_ACTOR
} from '../packages/plugins/src/modules/coding/index.js';

it('offers the current coding revision to the model and refuses direct names and pins', async () => {
  const service = new SkillService(new InMemorySkillStore());
  const actor = { tenantId: newEntityId(), userId: newEntityId() };
  const ctx = new Context();
  const fiber = ctx.plugin(createCodingPlugin(service));
  await fiber;
  try {
    await ctx.codingSkills.ensure(actor.tenantId);
    const read = (allowed = true) => installedSkillCatalog({ service }, actor, null, allowed);
    expect((await read(false)).data).toHaveLength(0);
    const session = installedSessionSkillProvider(
      () => read(),
      () => service
    );
    const initial = await session(actor);
    const item = lookupInstalledSkill(initial, 'coding-development', 'model')!;
    expect(item.invocation).toEqual({ model: true, user: false });
    for (const name of ['代码开发与验证', 'coding-development', item.skillId!])
      expect(() => lookupInstalledSkill(initial, name, 'user')).toThrow(
        'skill_selection_unavailable'
      );
    const pin = item.versions[0]!.selections[0]!;
    const scope = { tenantId: actor.tenantId, workspaceId: PRINCIPAL.workspaceId };
    const fixture = makeAuthority({ deps: () => ({ scope, skills: skillAuthorityOf(service) }) });
    const principal = { ...PRINCIPAL, ...scope };
    expect(await submit(fixture, { principal, scope, skills: [pin] })).toMatchObject({
      ok: false,
      reason: 'skill_selection_unauthorized'
    });
    const instruction = await service.readInstruction(actor.tenantId, pin.revisionId);
    expect(instruction.text).toBe(
      codingSkillDefinitions.find((s) => s.key.endsWith('coding-development'))!.instruction
    );
    await service.revokeRevision({
      tenantId: actor.tenantId,
      revisionId: pin.revisionId,
      actor: actor.userId,
      reasonCode: 'withdrawn'
    });
    expect(
      lookupInstalledSkill(await session(actor), 'coding-development', 'model')
    ).toBeUndefined();
  } finally {
    await fiber.dispose();
  }
});

it('publishes the shipped skill bytes once and retains old revisions after an application update', async () => {
  const service = new SkillService(new InMemorySkillStore()),
    tenantId = newEntityId();
  const ctx = new Context();
  const first = ctx.plugin(createCodingPlugin(service));
  const fibers = [first];
  await first;
  try {
    await Promise.all([ctx.codingSkills.ensure(tenantId), ctx.codingSkills.ensure(tenantId)]);
    const initial = await service.listSkills(tenantId);
    expect(initial).toHaveLength(4);
    const original = initial.find((skill) => skill.key === codingSkillDefinitions[0]!.key)!;
    expect(original.createdBy).toBe(CODING_SKILL_ACTOR);
    const bytes = (await service.readInstruction(tenantId, original.latestRevisionId!)).text;
    expect(bytes).toBe(codingSkillDefinitions[0]!.instruction);
    const catalog = ctx.codingSkills;
    await first.dispose();
    await expect(catalog.ensure(tenantId)).rejects.toThrow('停用');
    const updated = ctx.plugin(
      createCodingPlugin(
        service,
        codingSkillDefinitions.map((skill, i) =>
          i
            ? skill
            : { ...skill, version: '1.2.0', instruction: skill.instruction + '\n核验新增边界。' }
        )
      )
    );
    fibers.push(updated);
    await updated;
    await ctx.codingSkills.ensure(tenantId);
    const next = await service.getSkill(tenantId, { id: original.id });
    expect(next.latestRevisionNumber).toBe(2);
    expect(next.latestRevisionId).not.toBe(original.latestRevisionId);
    const visible = await installedSkillCatalog(
      { service },
      { tenantId, userId: newEntityId() },
      null,
      true
    );
    expect(visible.data.some((entry) => entry.skillId === original.id)).toBe(false);
    expect((await service.readInstruction(tenantId, original.latestRevisionId!)).text).toBe(bytes);
    await ctx.codingSkills.ensure(tenantId);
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
    key: codingSkillDefinitions[0]!.key,
    name: '用户保留',
    instruction: '用户内容'
  });
  const ctx = new Context();
  const fiber = ctx.plugin(createCodingPlugin(service));
  const fibers = [fiber];
  await fiber;
  try {
    await ctx.codingSkills.ensure(tenantId);
    const skills = await service.listSkills(tenantId);
    const archived = skills.find((skill) => skill.key === codingSkillDefinitions[1]!.key)!;
    const revoked = skills.find((skill) => skill.key === codingSkillDefinitions[2]!.key)!;
    await service.archiveSkill(tenantId, archived.id);
    await service.revokeRevision({
      tenantId,
      revisionId: revoked.latestRevisionId!,
      actor: newEntityId(),
      reasonCode: 'test-withdrawn'
    });
    await ctx.codingSkills.ensure(tenantId);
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
  const fiber = ctx.plugin(createCodingPlugin(service));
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
      await ctx.codingSkills.ensure(tenantId);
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
    expect(visible.json().data.every((item: { canManage: boolean }) => !item.canManage)).toBe(true);
    const builtin = visible.json().data[0];
    expect((await app.inject(`/api/v1/skill/detail?id=${builtin.id}`)).json().canManage).toBe(
      false
    );
    for (const [path, payload] of [
      [`profile?id=${builtin.id}`, { name: '不可覆盖' }],
      [`delete?id=${builtin.id}`, {}],
      [`revisions?id=${builtin.id}`, { manifest: {} }],
      [`revisions/revocations?id=${builtin.latestRevisionId}`, { reasonCode: 'withdraw' }]
    ] as const) {
      expect(
        (await app.inject({ method: 'POST', url: `/api/v1/skill/${path}`, payload })).statusCode
      ).toBe(403);
    }
    const owned = await service.createFromInstruction({
      tenantId: actor.tenantId,
      actor: actor.userId,
      key: 'user-owned',
      name: '我的技能',
      instruction: '用户指令'
    });
    expect((await app.inject(`/api/v1/skill/detail?id=${owned.id}`)).json().canManage).toBe(true);
    const saved = await app.inject({
      method: 'POST',
      url: `/api/v1/skill/profile?id=${owned.id}`,
      payload: { name: '已保存' }
    });
    expect(saved.statusCode).toBe(200);
    expect((await service.getSkill(actor.tenantId, { id: owned.id })).name).toBe('已保存');
  } finally {
    await app.close();
    await fiber.dispose();
  }
});

it('skips SQLite writes and revision bumps for unchanged, archived or user-owned shipped keys', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { SqliteDatabase } = await import('@keeco/storage/local');
  const { openSqliteSkillStore, SkillError, upsertInstructionSkill } =
    await import('@keeco/skills');
  const root = await mkdtemp(join(tmpdir(), 'keeco-builtin-skill-rev-'));
  const db = await SqliteDatabase.open(join(root, 'skills.sqlite'));
  try {
    const service = new SkillService(await openSqliteSkillStore(db));
    const tenantId = newEntityId();
    const revisionOf = async () =>
      Number(
        (await db.query('SELECT revision FROM skill_owner_state WHERE tenant_id=?', [tenantId]))
          .rows[0]?.['revision'] ?? 0
      );
    const input = {
      tenantId,
      actor: CODING_SKILL_ACTOR,
      key: 'builtin.coding.rev-check',
      name: '规范核验',
      description: '保持只读幂等',
      instruction: '第一版指令'
    };
    const created = await upsertInstructionSkill(service, input);
    const afterCreate = await revisionOf();
    expect(afterCreate).toBeGreaterThan(0);

    await upsertInstructionSkill(service, input);
    expect(await revisionOf()).toBe(afterCreate);

    // Extra existing locales/fields preserved by mergeAssetLocalization must not trigger rewrites.
    await service.updateProfile({
      tenantId,
      skillId: created.id,
      i18n: { defaultLocale: 'zh-CN', translations: { en: { name: 'Spec Check' } } }
    });
    const afterExtraLocale = await revisionOf();
    await upsertInstructionSkill(service, input);
    expect(await revisionOf()).toBe(afterExtraLocale);

    await service.updateProfile({ tenantId, skillId: created.id, name: '人工漂移名称' });
    const afterProfileDrift = await revisionOf();
    const reconciled = await upsertInstructionSkill(service, input);
    expect(reconciled.name).toBe('规范核验');
    const afterReconcile = await revisionOf();
    expect(afterReconcile).toBeGreaterThan(afterProfileDrift);

    await service.archiveSkill(tenantId, created.id);
    const afterArchive = await revisionOf();
    const archivedAttempt = upsertInstructionSkill(service, input);
    await expect(archivedAttempt).rejects.toBeInstanceOf(SkillError);
    await expect(archivedAttempt).rejects.toMatchObject({ code: 'skill_key_conflict' });
    expect(await revisionOf()).toBe(afterArchive);

    const foreignKey = 'builtin.coding.foreign-key';
    await service.createFromInstruction({
      tenantId,
      actor: newEntityId(),
      key: foreignKey,
      name: '用户技能',
      instruction: '用户指令'
    });
    const afterForeign = await revisionOf();
    await expect(
      upsertInstructionSkill(service, { ...input, key: foreignKey })
    ).rejects.toMatchObject({ code: 'skill_key_conflict' });
    expect(await revisionOf()).toBe(afterForeign);
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});
