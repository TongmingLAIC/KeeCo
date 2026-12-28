import { Context } from '@keeco/cordis';
import { describe, expect, it } from 'vitest';
import {
  AkoService,
  InMemoryAkoStore,
  SkillsAdmin,
  createSkillsPlugin,
  parseSkillUpgradeDecision,
  type AkoExecutor,
  type AkoProposer
} from '@keeco/skills';
import {
  InMemorySkillStore,
  SkillService,
  sha256Digest,
  type SkillArtifactAccess
} from '@keeco/skills';

const actor = { tenantId: 'tenant-a', userId: 'alice' };
const schemaDigest = sha256Digest('schema');
const fingerprint = sha256Digest('same-model-semantics');

async function fixture(executor?: AkoExecutor, proposer?: AkoProposer) {
  const skills = new SkillService(new InMemorySkillStore());
  const skill = await skills.createSkill({
    tenantId: actor.tenantId,
    key: 'summarize',
    name: 'Summarize',
    actor: actor.userId
  });
  const { revision } = await skills.publishRevision({
    tenantId: actor.tenantId,
    skillId: skill.id,
    actor: actor.userId,
    manifest: {
      instructionTemplate: 'Answer directly.',
      inputSchemaDigest: schemaDigest,
      outputSchemaDigest: schemaDigest,
      operations: ['answer']
    }
  });
  const model: AkoExecutor = executor ?? {
    async run({ instruction, prompt }) {
      return {
        content: instruction.includes('Always say PASS') ? `PASS ${prompt}` : `FAIL ${prompt}`,
        modelFingerprint: fingerprint,
        totalTokens: 10
      };
    }
  };
  const store = new InMemoryAkoStore();
  const ako = new AkoService({
    store,
    skills,
    executor: model,
    authorizeUpgradeDecision: async () => true,
    ...(proposer ? { proposer } : {})
  });
  const suite = await ako.createSuite(actor, {
    name: 'basic',
    cases: [
      {
        id: 'training',
        partition: 'train',
        prompt: 'alpha',
        checks: [{ kind: 'includes', value: 'PASS' }]
      },
      {
        id: 'unseen',
        partition: 'holdout',
        prompt: 'beta',
        checks: [{ kind: 'includes', value: 'PASS' }],
        critical: true
      }
    ]
  });
  return { ako, skills, skill, revision, suite, store };
}

describe('@keeco/skills optimization', () => {
  it('keeps skills-admin authoring at a private draft until an upgrade is approved', async () => {
    const { skills, revision, store } = await fixture();
    const root = new Context();
    const fiber = root.plugin(
      createSkillsPlugin({
        store,
        skills,
        executor: {
          async run() {
            return { content: 'unused', modelFingerprint: fingerprint };
          }
        }
      })
    );
    await fiber;
    const admin = new SkillsAdmin(
      root.skills,
      { async send() {} },
      async () => true,
      async () => true
    );
    const invocation = { actor, sessionId: 'authoring-collaboration', pinnedSkills: [] };
    const created = await admin.createSkill(invocation, {
      key: 'draft_only',
      name: 'Draft only'
    });
    expect((await admin.getSkill(invocation, { key: 'draft_only' })).id).toBe(created.id);
    const draft = await admin.saveDraft(invocation, {
      skillId: created.id,
      sourceRef: 'experience:example',
      sourceDigest: sha256Digest('source'),
      content: '# Draft only\nReview before publication.'
    });
    expect((await admin.getDraft(invocation, created.id))?.contentDigest).toBe(draft.contentDigest);
    expect(
      await admin.getDraft({ ...invocation, actor: { ...actor, userId: 'bob' } }, created.id)
    ).toBeNull();
    expect((await admin.getRevision(invocation, revision.id)).id).toBe(revision.id);
    expect((await skills.getSkill(actor.tenantId, { id: created.id })).latestRevisionId).toBeNull();
    await fiber.dispose();
  });

  it('records paired trials, gates on holdout and publishes only an explicitly promoted winner', async () => {
    const { ako, skills, skill, revision, suite } = await fixture();
    const candidate = await ako.createCandidate(actor, {
      skillId: skill.id,
      baseRevisionId: revision.id,
      instruction: 'Always say PASS.'
    });
    const report = await ako.evaluate(actor, {
      suiteId: suite.id,
      candidateId: candidate.id,
      modelIdentifier: 'model-a'
    });
    expect(report).toMatchObject({
      complete: true,
      eligible: true,
      train: { baseline: 0, candidate: 1 },
      holdout: { baseline: 0, candidate: 1 },
      baselineTokens: 20,
      candidateTokens: 20
    });
    expect(report.trials).toHaveLength(4);
    expect(report.trials.every((trial) => trial.outputDigest?.startsWith('sha256:'))).toBe(true);
    expect((await skills.getSkill(actor.tenantId, { id: skill.id })).latestRevisionId).toBe(
      revision.id
    );
    const requested = await ako.requestUpgrade(actor, 'collaboration-1', report.id);
    const promoted = await ako.decideUpgrade(actor, 'collaboration-1', requested.id, true);
    expect(promoted.status).toBe('published');
    expect((await skills.readInstruction(actor.tenantId, promoted.revisionId!)).text).toBe(
      'Always say PASS.'
    );
    expect((await ako.decideUpgrade(actor, 'collaboration-1', requested.id, true)).revisionId).toBe(
      promoted.revisionId
    );
  });

  it('refuses holdout regression and incomplete model evidence', async () => {
    const { ako, skill, revision, suite } = await fixture({
      async run({ instruction, prompt }) {
        if (prompt === 'beta' && instruction.includes('PASS')) throw new Error('upstream failed');
        return {
          content: instruction.includes('PASS') ? 'PASS' : 'FAIL',
          modelFingerprint: fingerprint
        };
      }
    });
    const candidate = await ako.createCandidate(actor, {
      skillId: skill.id,
      baseRevisionId: revision.id,
      instruction: 'Always say PASS.'
    });
    const report = await ako.evaluate(actor, {
      suiteId: suite.id,
      candidateId: candidate.id,
      modelIdentifier: 'model-a'
    });
    expect(report.complete).toBe(false);
    expect(report.eligible).toBe(false);
    expect(report.reasonCodes).toContain('incomplete');
    expect(report.reasonCodes).toContain('critical_regression');
    await expect(ako.requestUpgrade(actor, 'collaboration-1', report.id)).rejects.toMatchObject({
      code: 'ako_report_ineligible'
    });
  });

  it('checks structured output, model stability and explicit token budget', async () => {
    let calls = 0;
    const { ako, skill, revision } = await fixture({
      async run({ instruction }) {
        calls += 1;
        return {
          content: instruction.includes('PASS')
            ? '{"status":"PASS","count":3}'
            : '{"status":"FAIL","count":0}',
          modelFingerprint: calls === 4 ? sha256Digest('changed-route') : fingerprint,
          totalTokens: 12
        };
      }
    });
    const suite = await ako.createSuite(actor, {
      name: 'structured',
      maxCandidateTokens: 20,
      cases: [
        {
          id: 'one',
          partition: 'train',
          prompt: 'one',
          checks: [
            { kind: 'json_valid' },
            { kind: 'json_field_equals', path: 'status', value: 'PASS' },
            { kind: 'json_field_equals', path: 'count', value: 3 }
          ]
        },
        {
          id: 'two',
          partition: 'holdout',
          prompt: 'two',
          checks: [
            { kind: 'includes', value: 'PASS' },
            { kind: 'excludes', value: 'FAIL' }
          ]
        }
      ]
    });
    const candidate = await ako.createCandidate(actor, {
      skillId: skill.id,
      baseRevisionId: revision.id,
      instruction: 'Always say PASS.'
    });
    const report = await ako.evaluate(actor, {
      suiteId: suite.id,
      candidateId: candidate.id,
      modelIdentifier: 'model-a'
    });
    expect(report.train.candidate).toBe(1);
    expect(report.holdout.candidate).toBe(1);
    expect(report.eligible).toBe(false);
    expect(report.reasonCodes).toContain('model_drift');
    expect(report.reasonCodes).toContain('token_budget_exceeded');
  });

  it('never sends holdout cases to the proposer and persists each failed iteration', async () => {
    const seen: string[][] = [];
    const proposer: AkoProposer = {
      async propose({ trainingCases, trainingFailures }) {
        seen.push(trainingCases.map((item) => item.id));
        return trainingFailures.length ? 'Always say PASS.' : 'Try saying PASS on alpha.';
      }
    };
    const { ako, skill, revision, suite } = await fixture(undefined, proposer);
    const result = await ako.optimize(actor, {
      suiteId: suite.id,
      skillId: skill.id,
      baseRevisionId: revision.id,
      modelIdentifier: 'model-a',
      rounds: 2
    });
    expect(seen).toEqual([['training'], ['training']]);
    expect(result.candidates).toHaveLength(2);
    expect(result.reports.map((report) => report.eligible)).toEqual([false, true]);
    expect(result.candidates[1]?.parentCandidateId).toBe(result.candidates[0]?.id);
    expect(await ako.listReports(actor, result.candidates[0]!.id)).toHaveLength(1);
  });

  it('keeps tenant boundaries and fails when the base revision is revoked', async () => {
    const { ako, skills, skill, revision, suite } = await fixture();
    const candidate = await ako.createCandidate(actor, {
      skillId: skill.id,
      baseRevisionId: revision.id,
      instruction: 'Always say PASS.'
    });
    await expect(
      ako.getCandidate({ tenantId: 'tenant-b', userId: 'bob' }, candidate.id)
    ).rejects.toMatchObject({ code: 'ako_candidate_not_found' });
    await skills.revokeRevision({
      tenantId: actor.tenantId,
      revisionId: revision.id,
      actor: actor.userId,
      reasonCode: 'withdrawn'
    });
    await expect(
      ako.evaluate(actor, {
        suiteId: suite.id,
        candidateId: candidate.id,
        modelIdentifier: 'model-a'
      })
    ).rejects.toMatchObject({ code: 'skill_revoked' });
  });

  it('publishes a v2 entry through tenant-owned verified artifact bytes', async () => {
    const bytes = new Map<string, Uint8Array>();
    const put = (content: string) => {
      const value = new TextEncoder().encode(content);
      const digest = sha256Digest(value);
      bytes.set(digest, value);
      return { digest, sizeBytes: value.byteLength };
    };
    const original = put('Answer directly.');
    const access: SkillArtifactAccess = {
      async liveArtifactByDigest(_tenantId, contentDigest) {
        const value = bytes.get(contentDigest);
        return value
          ? {
              artifactId: contentDigest,
              digest: contentDigest,
              sizeBytes: value.byteLength,
              status: 'available'
            }
          : null;
      },
      async openArtifact(_tenantId, artifactId) {
        const value = bytes.get(artifactId)!;
        let done = false;
        return {
          async next() {
            if (done) return { done: true, value: undefined };
            done = true;
            return { done: false, value };
          },
          async close() {}
        };
      }
    };
    const skills = new SkillService(new InMemorySkillStore(), undefined, access);
    const skill = await skills.createSkill({
      tenantId: actor.tenantId,
      key: 'v2',
      name: 'v2',
      actor: actor.userId
    });
    const { revision } = await skills.publishRevision({
      tenantId: actor.tenantId,
      skillId: skill.id,
      actor: actor.userId,
      manifest: {
        entry: 'SKILL.md',
        inputSchemaDigest: schemaDigest,
        outputSchemaDigest: schemaDigest,
        operations: ['answer'],
        assets: [
          {
            path: 'SKILL.md',
            kind: 'instruction',
            mediaType: 'text/markdown',
            contentDigest: original.digest,
            sizeBytes: original.sizeBytes
          }
        ]
      }
    });
    const ako = new AkoService({
      store: new InMemoryAkoStore(),
      skills,
      executor: {
        async run({ instruction }) {
          return {
            content: instruction.includes('PASS') ? 'PASS' : 'FAIL',
            modelFingerprint: fingerprint
          };
        }
      },
      assetWriter: {
        async write(_actor, content) {
          return put(content);
        }
      },
      authorizeUpgradeDecision: async () => true
    });
    const suite = await ako.createSuite(actor, {
      name: 'v2',
      cases: [
        {
          id: 'one',
          partition: 'train',
          prompt: 'one',
          checks: [{ kind: 'exact', value: 'PASS' }]
        },
        {
          id: 'two',
          partition: 'holdout',
          prompt: 'two',
          checks: [{ kind: 'exact', value: 'PASS' }]
        }
      ]
    });
    const candidate = await ako.createCandidate(actor, {
      skillId: skill.id,
      baseRevisionId: revision.id,
      instruction: 'Always say PASS.'
    });
    const report = await ako.evaluate(actor, {
      suiteId: suite.id,
      candidateId: candidate.id,
      modelIdentifier: 'model-a'
    });
    expect(report.eligible).toBe(true);
    const request = await ako.requestUpgrade(actor, 'collaboration-v2', report.id);
    const published = await ako.decideUpgrade(actor, 'collaboration-v2', request.id, true);
    expect((await skills.readInstruction(actor.tenantId, published.revisionId!)).text).toBe(
      'Always say PASS.'
    );
  });

  it('drains accepted work before Cordis service disposal confirms release', async () => {
    const { skills } = await fixture();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const root = new Context();
    const fiber = root.plugin(
      createSkillsPlugin({
        store: new InMemoryAkoStore(),
        skills,
        executor: {
          async run() {
            return { content: 'PASS', modelFingerprint: fingerprint };
          }
        }
      })
    );
    await fiber;
    const host = root.skills;
    const operation = host.enter(async () => {
      await pending;
      return 'done';
    });
    await Promise.resolve();
    let closed = false;
    const disposal = fiber.dispose().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    await expect(host.enter(async () => 'late')).rejects.toThrow('技能优化服务正在关闭。');
    release();
    expect(await operation).toBe('done');
    await disposal;
    expect(host.released).toBe(true);
  });

  it('asks the collaboration owner before publishing and preserves rejection', async () => {
    const { skills, skill, revision, store } = await fixture();
    const root = new Context();
    const fiber = root.plugin(
      createSkillsPlugin({
        store,
        skills,
        authorizeUpgradeDecision: async (subject) => subject.userId === 'alice',
        executor: {
          async run({ instruction }) {
            return {
              content: instruction.includes('PASS') ? 'PASS' : 'FAIL',
              modelFingerprint: fingerprint,
              totalTokens: 10
            };
          }
        },
        proposer: {
          async propose() {
            return 'Always say PASS.';
          }
        }
      })
    );
    await fiber;
    const feedback: string[] = [];
    const provenance: {
      sourceInputSeq: number | undefined;
      answeringInputSeq: number | undefined;
    }[] = [];
    const feedbackUpgrades: ({ id: string; status: string } | undefined)[] = [];
    const admin = new SkillsAdmin(
      root.skills,
      {
        async send({ content, upgrade, sourceInputSeq, answeringInputSeq }) {
          provenance.push({ sourceInputSeq, answeringInputSeq });
          feedback.push(content);
          feedbackUpgrades.push(upgrade);
        }
      },
      async (_actor, permission) =>
        permission === 'workspace.content.manage' || permission === 'workspace.access',
      async (subject) => subject.userId === 'alice'
    );
    const invocation = {
      actor,
      sessionId: 'collab-1',
      sourceInputSeq: 1,
      answeringInputSeq: 3,
      pinnedSkills: [{ skillId: skill.id, revisionId: revision.id }]
    };
    const suite = await admin.createSuite(invocation, {
      skillId: skill.id,
      baseRevisionId: revision.id,
      name: 'owner approval',
      cases: [
        {
          id: 'train',
          partition: 'train',
          prompt: 'a',
          checks: [{ kind: 'exact', value: 'PASS' }]
        },
        {
          id: 'holdout',
          partition: 'holdout',
          prompt: 'b',
          checks: [{ kind: 'exact', value: 'PASS' }]
        }
      ]
    });
    const result = await admin.optimize(invocation, {
      suiteId: suite.id,
      skillId: skill.id,
      baseRevisionId: revision.id,
      modelIdentifier: 'model-a',
      rounds: 1
    });
    expect(result.upgrade?.status).toBe('pending');
    // The confirmation prompt is prose plus the structured upgrade attachment;
    // the decision command vocabulary (同意/拒绝技能升级 <id>) is unchanged.
    expect(feedback.at(-1)).toContain('请由会话所有者在下方确认或拒绝发布');
    expect(
      provenance.every((item) => item.sourceInputSeq === 1 && item.answeringInputSeq === 3)
    ).toBe(true);
    expect(result.upgrade).toMatchObject({ sourceInputSeq: 1, answeringInputSeq: 3 });
    expect(feedbackUpgrades.at(-1)).toMatchObject({
      id: result.upgrade!.id,
      status: 'pending'
    });
    expect((await skills.getSkill(actor.tenantId, { id: skill.id })).latestRevisionId).toBe(
      revision.id
    );
    await expect(
      admin.decideFromHumanMessage({
        actor: { ...actor, userId: 'mallory' },
        sessionId: 'collab-1',
        content: `同意技能升级 ${result.upgrade!.id}`
      })
    ).rejects.toMatchObject({ code: 'ako_upgrade_forbidden' });
    await expect(
      admin.decideFromHumanMessage({
        actor,
        sessionId: 'collab-other',
        content: `同意技能升级 ${result.upgrade!.id}`
      })
    ).rejects.toMatchObject({ code: 'ako_upgrade_forbidden' });
    const rejected = await admin.decideFromHumanMessage({
      actor,
      sessionId: 'collab-1',
      content: `拒绝技能升级 ${result.upgrade!.id}`
    });
    expect(rejected?.status).toBe('rejected');
    expect((await skills.getSkill(actor.tenantId, { id: skill.id })).latestRevisionId).toBe(
      revision.id
    );
    expect(parseSkillUpgradeDecision(`同意技能升级 ${result.upgrade!.id}`)).toEqual({
      requestId: result.upgrade!.id,
      approved: true
    });
    await fiber.dispose();
  });

  it('publishes only after a matching owner decision and rejects unpinned administration', async () => {
    const { skills, skill, revision, suite, store } = await fixture();
    const root = new Context();
    const fiber = root.plugin(
      createSkillsPlugin({
        store,
        skills,
        authorizeUpgradeDecision: async () => true,
        executor: {
          async run({ instruction }) {
            return {
              content: instruction.includes('PASS') ? 'PASS' : 'FAIL',
              modelFingerprint: fingerprint
            };
          }
        }
      })
    );
    await fiber;
    const admin = new SkillsAdmin(
      root.skills,
      { async send() {} },
      async () => true,
      async () => true
    );
    const invocation = {
      actor,
      sessionId: 'collab-2',
      pinnedSkills: [{ skillId: skill.id, revisionId: revision.id }]
    };
    await expect(
      admin.createCandidate(
        { ...invocation, pinnedSkills: [] },
        {
          skillId: skill.id,
          baseRevisionId: revision.id,
          instruction: 'Always say PASS.'
        }
      )
    ).rejects.toMatchObject({ code: 'ako_skill_not_pinned' });
    const candidate = await admin.createCandidate(invocation, {
      skillId: skill.id,
      baseRevisionId: revision.id,
      instruction: 'Always say PASS.'
    });
    const report = await admin.evaluate(invocation, {
      suiteId: suite.id,
      candidateId: candidate.id,
      modelIdentifier: 'model-a'
    });
    const request = await admin.requestUpgrade(invocation, report.id);
    expect(request.status).toBe('pending');
    const decision = {
      actor,
      sessionId: 'collab-2',
      content: `同意技能升级 ${request.id}`
    };
    const concurrent = await Promise.all([
      admin.decideFromHumanMessage(decision),
      admin.decideFromHumanMessage(decision)
    ]);
    expect(
      concurrent.every((item) => item?.status === 'published' || item?.status === 'publishing')
    ).toBe(true);
    const published = await admin.decideFromHumanMessage(decision);
    expect(published?.status).toBe('published');
    const current = await skills.getSkill(actor.tenantId, { id: skill.id });
    expect(current.latestRevisionId).toBe(published?.revisionId);
    expect(current.latestRevisionNumber).toBe(2);
    await fiber.dispose();
  });
});
