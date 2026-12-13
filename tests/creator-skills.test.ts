import { assetLocalization, type Principal } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { sha256Digest, SkillService, openSqliteSkillStore } from '@keeco/skills';
import { SqliteDatabase } from '@keeco/storage';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSkillRoutes } from '../apps/api/src/skill.js';

type Skill = {
  id: string;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  [field: string]: unknown;
};

/** A creator's own skills need no management permission: only the maker may write them. */
describe('a creator editing skills of their own', () => {
  let directory: string;
  let db: SqliteDatabase;
  let app: FastifyInstance;
  let service: SkillService;
  let signedIn: string | null;
  let principal: Principal | null;
  const tenantId = 'creator-tenant';
  const maker = newEntityId();
  const someone = newEntityId();
  const account = (userId: string): Principal => ({
    kind: 'account',
    accountId: userId,
    proof: { kind: 'session', sessionId: newEntityId() },
    scope: { tenantId, userId }
  });

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-creator-skills-'));
    db = await SqliteDatabase.open(join(directory, 'isolated.sqlite'));
    service = new SkillService(await openSqliteSkillStore(db));
    app = Fastify();
    registerSkillRoutes(app, {
      service,
      // Anyone may read the directory, as a plain member can. No management permission is granted.
      authorize: async (_actor, permission) => permission === 'workspace.access',
      resolveActor: () => (signedIn ? { tenantId, userId: signedIn } : null),
      authoringPrincipal: (request: FastifyRequest) =>
        request.headers['x-no-author'] ? null : principal
    });
  });
  afterAll(async () => {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });
  beforeEach(() => {
    signedIn = maker;
    principal = account(maker);
  });

  const create = (payload: object, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/skill/personal',
      headers: { 'content-type': 'application/json', ...headers },
      payload
    });
  const revise = (payload: object, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/skill/personal/revisions',
      headers: { 'content-type': 'application/json', ...headers },
      payload
    });
  const createSkill = async (fields: object) => {
    const response = await create(fields);
    expect(response.statusCode, response.body).toBe(201);
    return response.json<Skill>();
  };
  const listed = async (id: string) => {
    const response = await app.inject('/api/v1/skill');
    expect(response.statusCode).toBe(200);
    return response
      .json<{ data: { id: string; [field: string]: unknown }[] }>()
      .data.find((row) => row.id === id);
  };
  const current = async (id: string) => service.getSkill(tenantId, { id });
  const entryOf = async (skillId: string) => {
    const skill = await current(skillId);
    const revision = await service.getRevision(tenantId, skill.latestRevisionId!);
    return (revision.manifest as { instructionTemplate?: string }).instructionTemplate;
  };

  it('creates a skill for the signed-in maker without any management permission', async () => {
    const skill = await createSkill({
      name: '周报写作',
      description: '按项目整理本周进展',
      instruction: '按项目分组列出本周完成、进行中和下周计划。'
    });
    expect(skill).toMatchObject({ name: '周报写作', latestRevisionNumber: 1, tenantId });
    // The directory reads it as something the user developed, not imported.
    expect(await listed(skill.id)).toMatchObject({
      key: expect.stringMatching(/^authored\./),
      origin: 'authored',
      createdByCurrentUser: true
    });
    expect(await entryOf(skill.id)).toBe('按项目分组列出本周完成、进行中和下周计划。');
  });

  it('publishes a new revision carrying the edited entry and profile', async () => {
    const created = await createSkill({ name: '初稿', description: '', instruction: '第一版' });
    signedIn = someone;
    expect((await listed(created.id))?.createdByCurrentUser).toBe(false);
    signedIn = maker;

    const response = await revise({
      skillId: created.id,
      expectedLatestRevisionId: created.latestRevisionId,
      name: '定稿',
      description: '改好了',
      instruction: '第二版'
    });
    expect(response.statusCode, response.body).toBe(201);
    expect(response.json()).toMatchObject({ skillId: created.id, revisionNumber: 2 });
    const skill = await current(created.id);
    const profile = assetLocalization(skill);
    expect(JSON.stringify(profile)).toContain('改好了');
    expect(skill.latestRevisionNumber).toBe(2);
    expect(await entryOf(created.id)).toBe('第二版');
  });

  it('never makes a revision when the entry is unchanged', async () => {
    const created = await createSkill({ name: '原样', instruction: '同一份指令' });
    const response = await revise({
      skillId: created.id,
      expectedLatestRevisionId: created.latestRevisionId,
      name: '改名也可以',
      description: '',
      instruction: '同一份指令'
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ id: created.latestRevisionId, revisionNumber: 1 });
    expect(await current(created.id)).toMatchObject({
      name: '改名也可以',
      latestRevisionNumber: 1
    });
  });

  it.each(['另一个修订', '原始正文'])(
    'keeps the winning profile when a concurrent edit submits %s',
    async (instruction) => {
      const created = await createSkill({
        name: '原始名称 ' + instruction,
        description: '原始简介',
        instruction: '原始正文'
      });
      const base = { skillId: created.id, expectedLatestRevisionId: created.latestRevisionId };
      const paused = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const getRevision = service.getRevision.bind(service);
      const read = vi.spyOn(service, 'getRevision').mockImplementationOnce(async (...args) => {
        const revision = await getRevision(...args);
        paused.resolve();
        await release.promise;
        return revision;
      });
      const stale = revise({
        ...base,
        name: '冲突名称',
        description: '冲突简介',
        instruction
      });
      try {
        await paused.promise;
        const winner = await revise({
          ...base,
          name: '已发布名称',
          description: '已发布简介',
          instruction: '已发布正文'
        });
        expect(winner.statusCode, winner.body).toBe(201);
      } finally {
        release.resolve();
        await stale;
        read.mockRestore();
      }
      const response = await stale;
      expect(response.statusCode, response.body).toBe(409);
      expect(response.json().error.code).toBe('skill_conflict');
      expect(await current(created.id)).toMatchObject({
        name: '已发布名称',
        description: '已发布简介',
        latestRevisionNumber: 2
      });
      expect(await entryOf(created.id)).toBe('已发布正文');
    }
  );

  it('keeps the current profile when the edited entry fails publication validation', async () => {
    const created = await createSkill({ name: '原名', description: '原简介', instruction: '正文' });
    const response = await revise({
      skillId: created.id,
      expectedLatestRevisionId: created.latestRevisionId,
      name: '新名称',
      description: '新简介',
      instruction: '含有 secret=placeholder 的正文'
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error.code).toBe('invalid_manifest');
    expect(await current(created.id)).toMatchObject({
      name: '原名',
      description: '原简介',
      latestRevisionId: created.latestRevisionId
    });
    expect(await entryOf(created.id)).toBe('正文');
  });

  it('refuses to revise a skill the caller did not make', async () => {
    const created = await createSkill({ name: '别人的草稿', instruction: '别人的内容' });
    signedIn = someone;
    principal = account(someone);
    const response = await revise({
      skillId: created.id,
      expectedLatestRevisionId: created.latestRevisionId,
      name: '改掉',
      instruction: '改成我的'
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('skill_forbidden');
    expect(await entryOf(created.id)).toBe('别人的内容');
  });

  it('refuses to overwrite a revision published after the editor was opened', async () => {
    const created = await createSkill({ name: '并发', instruction: '第一版' });
    const first = await revise({
      skillId: created.id,
      expectedLatestRevisionId: created.latestRevisionId,
      name: '并发',
      instruction: '抢先发布的第二版'
    });
    expect(first.statusCode, first.body).toBe(201);
    const stale = await revise({
      skillId: created.id,
      expectedLatestRevisionId: created.latestRevisionId,
      name: '并发',
      instruction: '我手里的第二版'
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('skill_conflict');
    expect(await entryOf(created.id)).toBe('抢先发布的第二版');
  });

  it('requires a signed-in maker whom the host authenticates as an author', async () => {
    const payload = { name: '无人', instruction: '没有作者' };
    signedIn = null;
    expect((await create(payload)).statusCode).toBe(403);
    signedIn = maker;
    expect((await create(payload, { 'x-no-author': '1' })).statusCode).toBe(403);
    expect(
      (
        await revise(
          {
            skillId: newEntityId(),
            expectedLatestRevisionId: null,
            name: '无人',
            instruction: '没有作者'
          },
          { 'x-no-author': '1' }
        )
      ).statusCode
    ).toBe(403);
  });

  it('rejects a blank entry, unknown fields and a missing revision id', async () => {
    const blank = await create({ name: '空指令', instruction: '   ' });
    expect(blank.statusCode).toBe(400);
    expect(blank.json().error.message).toBe('Skill instruction is required.');
    const extra = await create({ name: '多余字段', instruction: '内容', enterpriseId: 'x' });
    expect(extra.statusCode).toBe(400);
    const missing = await revise({ skillId: newEntityId(), instruction: '没有版本号' });
    expect(missing.statusCode).toBe(400);
  });

  it('leaves a skill with attached files to an editor that can keep them', async () => {
    const created = await createSkill({ name: '带附件', instruction: '入口' });
    const skill = await current(created.id);
    await service.publishRevision({
      tenantId,
      skillId: created.id,
      actor: maker,
      expectedLatestRevisionId: skill.latestRevisionId,
      manifest: {
        ...assetLocalization(skill),
        entry: 'SKILL.md',
        assets: [
          {
            path: 'SKILL.md',
            kind: 'instruction',
            mediaType: 'text/markdown',
            contentDigest: sha256Digest('入口'),
            sizeBytes: 6
          }
        ],
        inputSchemaDigest: sha256Digest('{}'),
        outputSchemaDigest: sha256Digest('{}'),
        operations: ['execute']
      }
    });
    const withFiles = await current(created.id);
    const response = await revise({
      skillId: created.id,
      expectedLatestRevisionId: withFiles.latestRevisionId,
      name: '带附件',
      instruction: '改入口'
    });
    expect(response.statusCode, response.body).toBe(400);
    expect(response.json().error.code).toBe('invalid_revision');
    expect((await current(created.id)).latestRevisionId).toBe(withFiles.latestRevisionId);
  });
});
