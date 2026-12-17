import { allowedSessionApplication } from './helpers/session-application.js';
import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { SkillService, InMemorySkillStore } from '@keeco/skills';
import { skillAuthorityOf } from '@keeco/execution-plane';
import {
  sessionOfficeScenarioSchema,
  sessionSubmissionRequestSchema,
  type SessionOfficeScenario
} from '@keeco/contracts';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionService,
  type SessionExecutionPort
} from '@keeco/session';
import {
  ensureRecommendedSkills,
  recommendedSkillKeys
} from '@keeco/plugins/office/scenario-skills';
import { registerSessionRoutes } from '../apps/api/src/sessions.js';

const tenant = 'office-test';
const selection: SessionOfficeScenario = { id: 'research', revision: 1 };

describe('office scenario skills', () => {
  it('publishes the recommended skills per scenario and reuses pinned revisions', async () => {
    const service = new SkillService(new InMemorySkillStore());
    const authority = skillAuthorityOf(service);
    let common: string | undefined;
    for (const id of [
      'document',
      'research',
      'analysis',
      'meeting',
      'project',
      'presentation'
    ] as const) {
      const pins = await ensureRecommendedSkills(service, tenant, { id, revision: 1 });
      expect(pins).toHaveLength(4);
      if (common) expect(pins[0]!.revisionId).toBe(common);
      common = pins[0]!.revisionId;
      expect(await ensureRecommendedSkills(service, tenant, { id, revision: 1 })).toEqual(pins);
      for (const pin of pins) {
        const revision = await authority.getRevision(tenant, pin.revisionId);
        expect(revision).toMatchObject({
          skillId: pin.skillId,
          status: 'ready',
          revoked: false,
          skillStatus: 'active'
        });
        const instruction = await authority.getInstruction!(tenant, pin.revisionId);
        expect(instruction.text.length).toBeGreaterThan(100);
        expect(instruction.entryContentDigest).toMatch(/^sha256:/);
      }
    }
  });

  it('keeps skills decoupled from scenarios: recommendations are references into one shared catalog', async () => {
    const service = new SkillService(new InMemorySkillStore());
    const pinCounts = new Map<string, number>();
    for (const id of [
      'document',
      'research',
      'analysis',
      'meeting',
      'project',
      'presentation'
    ] as const) {
      const keys = recommendedSkillKeys(id);
      expect(keys).not.toContain('goal-decision-review');
      // Every scenario opens with the shared intake skill, and the pick
      // beyond its core pair comes from the extended library — one pool,
      // not per-scenario assets.
      expect(keys[0]).toBe('task-understanding');
      const pins = await ensureRecommendedSkills(service, tenant, { id, revision: 1 });
      expect(pins).toHaveLength(keys.length);
      const libraryPick = await service.getSkill(tenant, { id: pins[3]!.skillId });
      expect(libraryPick.key.startsWith('library.')).toBe(true);
      for (const pin of pins) pinCounts.set(pin.skillId, (pinCounts.get(pin.skillId) ?? 0) + 1);
    }
    // 13 builtin catalog skills + 6 distinct library picks = 19 skills total;
    // the intake skill is recommended by all six scenarios yet exists once.
    expect(pinCounts.size).toBe(19);
    const documentPins = await ensureRecommendedSkills(service, tenant, {
      id: 'document',
      revision: 1
    });
    expect(pinCounts.get(documentPins[0]!.skillId)).toBe(6);
  });

  it('does not replace a withdrawn skill or read pins across tenants', async () => {
    const service = new SkillService(new InMemorySkillStore());
    const pins = await ensureRecommendedSkills(service, tenant, selection);
    await expect(service.readInstruction('other-tenant', pins[0]!.revisionId)).rejects.toThrow();
    await service.revokeRevision({
      tenantId: tenant,
      revisionId: pins[1]!.revisionId,
      actor: 'admin',
      reasonCode: 'withdrawn'
    });
    await expect(ensureRecommendedSkills(service, tenant, selection)).rejects.toThrow();
  });

  it('upgrades an outdated builtin copy to the shipped definition through a new revision', async () => {
    const service = new SkillService(new InMemorySkillStore());
    // Seed an older builtin revision the way a previous release shipped it.
    const stale = await service.createFromInstruction({
      tenantId: tenant,
      actor: 'system:office-scenarios',
      key: 'builtin.office.v1.task-understanding',
      name: '任务理解（旧版）',
      description: '旧描述',
      instruction: '# 任务理解与材料整理\n旧内容：读取材料，理解任务。'
    });
    const pins = await ensureRecommendedSkills(service, tenant, selection);
    expect(pins[0]!.skillId).toBe(stale.id);
    expect(pins[0]!.revisionId).not.toBe(stale.latestRevisionId);
    const upgraded = await service.getSkill(tenant, { id: stale.id });
    // The profile follows the shipped definition; the old revision stays intact.
    expect(upgraded.name).toBe('任务分析');
    expect(upgraded.latestRevisionNumber).toBe(2);
    const instruction = await service.readInstruction(tenant, pins[0]!.revisionId);
    expect(instruction.text).toContain('任务画像');
    const sealedOldBytes = await service.readInstruction(tenant, stale.latestRevisionId!);
    expect(sealedOldBytes.text).toContain('旧内容');
    // Re-running with the shipped content is idempotent.
    const replay = await ensureRecommendedSkills(service, tenant, selection);
    expect(replay[0]!.revisionId).toBe(pins[0]!.revisionId);
  });

  it('accepts only a fixed preset and rejects hidden scene metadata on submission', () => {
    expect(sessionOfficeScenarioSchema.safeParse(selection).success).toBe(true);
    for (const value of [
      { id: 'custom', revision: 1 },
      { ...selection, instructions: 'injected' },
      { ...selection, revision: 2 }
    ])
      expect(sessionOfficeScenarioSchema.safeParse(value).success).toBe(false);
    expect(
      sessionSubmissionRequestSchema.safeParse({
        submissionToken: 'test-office-token-0001',
        kind: 'advance',
        text: '比较资料',
        content: { text: '比较资料', officeScenario: selection }
      }).success
    ).toBe(false);
  });

  it('uses the normal admission path with skill pins while preserving the user message and attachments', async () => {
    const core = createMemorySessionCore();
    const store = new InMemorySessionStore(core);
    const admission = new InMemorySessionAdmission(core);
    const skillService = new SkillService(new InMemorySkillStore());
    const preflight = vi.fn<SessionExecutionPort['preflight']>().mockResolvedValue({ ok: true });
    const submitRun = vi
      .fn<SessionExecutionPort['submitRun']>()
      .mockResolvedValue({ outcome: 'created', runId: 'run-office' });
    const service = new SessionService({
      store,
      admission,
      execution: { preflight, submitRun, cancelRun: async () => true }
    });
    const app = Fastify();
    registerSessionRoutes(app, {
      application: allowedSessionApplication,
      service,
      store,
      admission,
      scenarioSkills: skillService,
      workspaceId: 'ws',
      resolveActor: () => ({ tenantId: tenant, userId: 'user' })
    });
    try {
      const prepared = await app.inject({
        method: 'POST',
        url: '/api/v1/session-scenarios/prepare',
        payload: selection
      });
      expect(prepared.statusCode).toBe(200);
      const pins = prepared.json().skills;
      expect(pins).toHaveLength(4);
      // A user removes one selected skill before sending. No server auto-adds it.
      const chosen = pins.slice(1);
      const token = (await app.inject({ method: 'POST', url: '/api/v1/session-drafts' })).json()
        .submissionToken;
      const body = {
        submissionToken: token,
        kind: 'advance',
        text: '比较这三篇论文的方法',
        skills: chosen,
        attachmentVersionIds: ['uploaded-paper']
      };
      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        payload: body
      });
      expect(response.statusCode).toBe(202);
      const result = response.json();
      expect(preflight).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: body.text, skills: chosen })
      );
      expect(preflight.mock.calls[0]?.[0]).not.toHaveProperty('plugins');
      expect(submitRun).toHaveBeenCalledWith(expect.objectContaining({ prompt: body.text }));
      const input = await admission.getInput(
        { tenantId: tenant },
        result.sessionId,
        result.inputId
      );
      expect(input?.content).toEqual({ text: body.text });
      expect(input?.attachmentVersionIds).toEqual(['uploaded-paper']);
      const replay = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        payload: body
      });
      expect(replay.statusCode).toBe(202);
      expect(replay.json().inputId).toBe(result.inputId);
      expect(submitRun).toHaveBeenCalledOnce();
      const conflict = await app.inject({
        method: 'POST',
        url: '/api/v1/session-inputs',
        payload: {
          ...body,
          skills: pins
        }
      });
      expect(conflict.statusCode).toBe(409);
    } finally {
      await app.close();
    }
  });
});

it('refreshes existing builtin display metadata without installing other skills or changing old pins', async () => {
  const { refreshOfficeSkillCatalog } = await import('@keeco/plugins/office/scenario-skills');
  const { localizedAssetTags, localizedAsset } = await import('@keeco/contracts');
  const service = new SkillService(new InMemorySkillStore());
  const old = await service.createFromInstruction({
    tenantId: tenant,
    actor: 'system:office-scenarios',
    key: 'builtin.office.v1.task-understanding',
    name: '旧名称',
    description: '旧描述',
    instruction: '保留旧版本指令。'
  });
  const user = await service.createFromInstruction({
    tenantId: tenant,
    actor: 'user',
    key: 'library.copywriting',
    name: '我的写作技能',
    instruction: '用户指令。'
  });
  await refreshOfficeSkillCatalog(service, tenant, await service.listSkills(tenant));
  const skills = await service.listSkills(tenant);
  expect(skills).toHaveLength(2);
  const current = skills.find((skill) => skill.id === old.id)!;
  expect(current.key).toBe(old.key);
  expect(localizedAsset(current, 'en-US').name).toBe('Task analysis');
  expect(localizedAssetTags(current, 'zh-CN').map((tag) => tag.label)).toEqual([
    '办公',
    '项目管理'
  ]);
  expect((await service.readInstruction(tenant, old.latestRevisionId!)).text).toBe(
    '保留旧版本指令。'
  );
  expect(await service.getSkill(tenant, { id: user.id })).toEqual(user);
  await refreshOfficeSkillCatalog(service, tenant, skills);
  expect((await service.getSkill(tenant, { id: old.id })).latestRevisionId).toBe(
    current.latestRevisionId
  );
  await service.archiveSkill(tenant, old.id);
  await refreshOfficeSkillCatalog(service, tenant, await service.listSkills(tenant));
  expect((await service.getSkill(tenant, { id: old.id })).status).toBe('archived');
});
