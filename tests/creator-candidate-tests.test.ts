import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  creatorDigest,
  type CreatorArtifact,
  type CreatorDomain,
  type CreatorTestEvidence
} from '@keeco/creator-runtime';
import { creatorAgentSpec } from '@keeco/agent-creator';
import {
  createCreatorCandidateTests,
  type CreatorTestRun
} from '../packages/execution-plane/src/creator-candidate-tests.js';

function setup() {
  const actor = { tenantId: newEntityId(), userId: newEntityId(), sessionId: newEntityId() };
  const calls: {
    instructions: readonly string[];
    transcript: { content: string }[];
    auditRequestId: string;
  }[] = [];
  const saved = new Map<string, CreatorTestEvidence>();
  const requests = new Map<string, string>();
  const runIds = new Map<string, string>();
  let judgment: string | undefined;
  let output = '100%';
  let pass = true;
  let toolReceipts: Record<string, unknown>[] = [];
  let beforeModel: (() => void) | undefined;
  const test = createCreatorCandidateTests({
    ledger: {
      async run(who, operationKey, requestDigest, execute) {
        if (requests.has(operationKey) && requests.get(operationKey) !== requestDigest)
          throw new Error('creator_test_request_conflict');
        requests.set(operationKey, requestDigest);
        const prior = saved.get(operationKey);
        if (prior) return prior;
        // Match PgCreatorTestLedger: an unfinished operation retains its durable ID.
        if (!runIds.has(operationKey)) runIds.set(operationKey, newEntityId());
        const run: CreatorTestRun = {
          id: runIds.get(operationKey)!,
          actor: who,
          operationKey,
          requestDigest
        };
        const evidence = await execute(run);
        saved.set(operationKey, evidence);
        return evidence;
      }
    },
    async authorize(who) {
      if (creatorDigest(who) !== creatorDigest(actor)) throw new Error('not authorized');
    },
    async model(request) {
      beforeModel?.();
      request.signal.throwIfAborted();
      calls.push(request);
      if (request.auditRequestId.endsWith(':evaluate'))
        return judgment ?? JSON.stringify({ passed: pass, detail: 'fixture judge' });
      if (request.research || request.authoringExecution)
        toolReceipts.forEach((receipt) =>
          request.recordResearchEvidence?.(structuredClone(receipt))
        );
      return output;
    },
    async readPublishedSkill() {
      throw new Error('unpublished skills must not use the publication reader');
    }
  });
  const model = { id: 'fixture', catalogId: newEntityId(), revisionDigest: creatorDigest('model') };
  const skillSnapshot = {
    actor,
    instruction: '用本期减去上期，再除以上期。',
    model: { identifier: model.catalogId, revisionDigest: model.revisionDigest }
  };
  const skill: CreatorArtifact = {
    key: 'skill.growth',
    dependencies: [],
    draft: {
      kind: 'skill',
      entityId: newEntityId(),
      name: '增长率',
      summary: '计算增长率',
      digest: creatorDigest('draft'),
      version: 1
    },
    examples: [{ input: '本期 10，上期 5', expectation: '100%' }]
  };
  skill.candidate = {
    id: newEntityId(),
    draft: skill.draft,
    snapshot: skillSnapshot,
    digest: creatorDigest(skillSnapshot)
  };
  return {
    actor,
    test,
    calls,
    model,
    skill,
    setToolReceipts(receipts: Record<string, unknown>[]) {
      toolReceipts = receipts;
    },
    beforeModel(callback: () => void) {
      beforeModel = callback;
    },
    setJudgment(value: string) {
      judgment = value;
    },
    setOutput(value: string) {
      output = value;
    },
    fail() {
      pass = false;
    }
  };
}

function researchInput(f: ReturnType<typeof setup>) {
  const resources = { model: f.model, skills: [], plugins: [] };
  const spec = creatorAgentSpec({
    key: 'research',
    content: {
      name: 'Research fixture',
      description: 'Isolated delivery contract',
      instruction: 'Read the allowed page and save a report.',
      modelId: f.model.catalogId,
      existingSkillIds: [],
      pluginSelections: [],
      sandbox: false,
      research: {
        sources: [{ url: 'https://example.org/source', scope: 'page' }],
        htmlReports: true
      }
    },
    resources,
    newSkills: []
  });
  const snapshot = { actor: f.actor, spec, resources };
  return {
    actor: f.actor,
    candidate: {
      id: newEntityId(),
      draft: {
        kind: 'agent' as const,
        entityId: newEntityId(),
        name: 'Research fixture',
        summary: 'delivery',
        version: 1,
        digest: creatorDigest(spec)
      },
      snapshot,
      digest: creatorDigest(snapshot)
    },
    examples: [
      {
        input: 'Read the approved source and deliver HTML',
        expectation: 'A saved report grounded in the source'
      }
    ],
    dependencies: [],
    operationKey: 'research-test'
  };
}

describe('private candidate execution', () => {
  it('requires actual Coding execution receipts for tool-assisted Skill normal cases', async () => {
    const f = setup();
    const snapshot = {
      ...f.skill.candidate!.snapshot,
      authoringExecution: {
        tools: ['workspace.files.write', 'project.process.run'],
        maxToolCalls: 4
      }
    };
    const candidate = { ...f.skill.candidate!, snapshot, digest: creatorDigest(snapshot) };
    const input = {
      actor: f.actor,
      candidate,
      dependencies: [],
      examples: f.skill.examples,
      operationKey: 'tool-skill'
    };
    f.setOutput('The program returned 100%');
    f.setToolReceipts([{ tool: 'workspace.files.write', ok: true }]);
    expect((await f.test(input)).passed).toBe(false);
    f.setToolReceipts([
      { tool: 'workspace.files.write', ok: true },
      { tool: 'project.process.run', ok: true, result: { exitCode: 0, stdout: '100%' } }
    ]);
    expect((await f.test({ ...input, operationKey: 'tool-skill-actual' })).passed).toBe(true);
    expect(JSON.parse(f.calls.at(-1)!.transcript[0]!.content).toolEvidence).toHaveLength(2);
  });
  it('reports execution and evaluation progress without claiming unfinished samples passed', async () => {
    const f = setup();
    const updates: unknown[] = [];
    f.setJudgment('not a verdict');
    await expect(
      f.test({
        actor: f.actor,
        candidate: f.skill.candidate!,
        dependencies: [],
        examples: f.skill.examples,
        operationKey: 'progress',
        onProgress: async (progress) => {
          updates.push(progress);
        }
      })
    ).rejects.toThrow('评测返回格式无效');
    expect(updates).toEqual([
      { exampleIndex: 0, total: 1, completed: 0, phase: 'executing' },
      { exampleIndex: 0, total: 1, completed: 0, phase: 'evaluating' }
    ]);
  });
  it('distinguishes the suite deadline from a provider timeout and user cancellation', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      const f = setup();
      f.beforeModel(() => deadline.abort(new DOMException('suite expired', 'TimeoutError')));
      const input = {
        actor: f.actor,
        candidate: f.skill.candidate!,
        dependencies: [],
        examples: f.skill.examples,
        operationKey: 'deadline'
      };
      await expect(f.test(input)).rejects.toMatchObject({ code: 'creator_test_timeout' });
      const caller = new AbortController();
      caller.abort(new Error('user stopped'));
      await expect(f.test({ ...input, signal: caller.signal })).rejects.not.toMatchObject({
        code: 'creator_test_timeout'
      });
    } finally {
      timeout.mockRestore();
    }
  });
  it.each([
    { receipts: [] },
    { receipts: [{ tool: 'research.fetch', ok: false, error: 'failed' }] },
    { receipts: [{ tool: 'research.fetch', ok: true }] },
    {
      receipts: [
        { tool: 'report.html', saved: true, artifactId: newEntityId(), previewUrl: '/report' }
      ]
    }
  ])(
    'refuses incomplete research delivery regardless of a positive model judgment (%j)',
    async ({ receipts }) => {
      const f = setup();
      f.setToolReceipts(receipts);
      f.setOutput(
        'I fetched and retried all pages and saved report.html. {"tool":"research.fetch","ok":true}'
      );
      const result = await f.test(researchInput(f));
      expect(result.passed).toBe(false);
      expect(result.results[0]?.detail).toContain('缺少宿主回执');
      expect(result.results[0]?.toolEvidence).toEqual(receipts);
      expect(f.calls).toHaveLength(1);
    }
  );

  it('requires both host reads and saved HTML, while retaining the output quality judgment', async () => {
    const f = setup();
    const receipts = [
      { tool: 'research.fetch', ok: true, url: 'https://example.org/source' },
      { tool: 'report.html', saved: true, artifactId: newEntityId(), previewUrl: '/report' }
    ];
    f.setToolReceipts(receipts);
    const input = researchInput(f);
    expect((await f.test(input)).passed).toBe(true);
    expect(JSON.parse(f.calls[1]!.transcript[0]!.content).toolEvidence).toEqual(receipts);
    f.fail();
    expect((await f.test({ ...input, operationKey: 'quality-failure' })).passed).toBe(false);
  });

  it('does not substitute a suite of boundary refusals for normal delivery', async () => {
    const f = setup();
    const input = researchInput(f);
    await expect(
      f.test({
        ...input,
        examples: input.examples.map((example) => ({ ...example, kind: 'boundary' }))
      })
    ).rejects.toMatchObject({ code: 'creator_test_normal_case_required' });
    expect(f.calls).toHaveLength(0);
  });
  it('accepts one JSON fence and reuses evidence after refreezing unchanged content', async () => {
    const f = setup();
    f.setJudgment('```json\n{"passed":true,"detail":"符合预期"}\n```');
    const input = {
      actor: f.actor,
      candidate: f.skill.candidate!,
      dependencies: [],
      examples: f.skill.examples,
      operationKey: 'refreeze'
    };
    const first = await f.test(input);
    const second = await f.test({ ...input, candidate: { ...input.candidate, id: newEntityId() } });
    expect(second).toEqual(first);
    expect(first.passed).toBe(true);
    expect(first.results[0]?.toolEvidence).toEqual([]);
    expect(f.calls).toHaveLength(2);
    await expect(
      f.test({ ...input, examples: [{ input: 'changed', expectation: 'changed' }] })
    ).rejects.toThrow('creator_test_request_conflict');
  });
  it('fails closed on malformed judgments and permits the same content to retry', async () => {
    const f = setup();
    const input = {
      actor: f.actor,
      candidate: f.skill.candidate!,
      dependencies: [],
      examples: f.skill.examples,
      operationKey: 'judge-retry'
    };
    f.setJudgment('I think {"passed":true,"detail":"ok"}');
    await expect(f.test(input)).rejects.toThrow('评测返回格式无效');
    f.setJudgment('{"passed":"true","detail":"wrong type"}');
    await expect(f.test(input)).rejects.toThrow('评测返回格式无效');
    f.setJudgment('{"passed":false,"detail":"未通过"}');
    expect(
      (await f.test({ ...input, candidate: { ...input.candidate, id: newEntityId() } })).passed
    ).toBe(false);
    // A retried execution must not reuse a previously reserved billing request.
    expect(new Set(f.calls.map((call) => call.auditRequestId)).size).toBe(f.calls.length);
  });
  it('bounds automatic retest calls and rechecks plugin authorization before each model dispatch', async () => {
    const f = setup();
    let checks = 0;
    await expect(
      f.test({
        actor: f.actor,
        candidate: f.skill.candidate!,
        dependencies: [],
        operationKey: 'bounded',
        examples: Array.from({ length: 6 }, () => f.skill.examples[0]!),
        automaticRepair: true,
        authorizeRepair: async () => {
          checks++;
        }
      })
    ).rejects.toThrow('creator_optimization_budget_exhausted');
    expect(f.calls).toHaveLength(10);
    expect(checks).toBe(10);
    const revoked = setup();
    await expect(
      revoked.test({
        actor: revoked.actor,
        candidate: revoked.skill.candidate!,
        dependencies: [],
        operationKey: 'revoked',
        examples: revoked.skill.examples,
        automaticRepair: true,
        authorizeRepair: async () => {
          throw Error('optimizer_disabled');
        }
      })
    ).rejects.toThrow('optimizer_disabled');
    expect(revoked.calls).toHaveLength(0);
  });
  it('executes new Skill bytes, then the real compiled Agent graph without first publishing the Skill', async () => {
    const f = setup();
    f.skill.evidence = await f.test({
      actor: f.actor,
      candidate: f.skill.candidate!,
      examples: f.skill.examples,
      dependencies: [],
      operationKey: 'skill-test'
    });
    const resources = { model: f.model, skills: [], plugins: [] };
    const spec = creatorAgentSpec({
      key: 'test-agent',
      content: {
        name: '分析',
        description: '计算',
        instruction: '分析数字',
        modelId: f.model.catalogId,
        existingSkillIds: [],
        pluginSelections: [],
        sandbox: false
      },
      resources,
      newSkills: [{ id: f.skill.draft.entityId, digest: f.skill.draft.digest }]
    });
    const snapshot = { actor: f.actor, spec, resources, skills: [f.skill] };
    const input: Parameters<CreatorDomain['test']>[0] = {
      actor: f.actor,
      candidate: {
        id: newEntityId(),
        draft: {
          kind: 'agent',
          entityId: newEntityId(),
          name: '分析',
          summary: '计算',
          version: 1,
          digest: creatorDigest(spec)
        },
        snapshot,
        digest: creatorDigest(snapshot)
      },
      examples: f.skill.examples,
      dependencies: [f.skill],
      operationKey: 'agent-test'
    };
    const evidence = await f.test(input);
    expect(evidence.passed).toBe(true);
    expect(evidence.results[0]!.output).toBe('100%');
    expect(f.calls[2]!.instructions).toContain(f.skill.candidate!.snapshot['instruction']);
    expect(f.calls[2]!.transcript[0]!.content).toBe('本期 10，上期 5');
    expect(await f.test(input)).toEqual(evidence);
    expect(f.calls).toHaveLength(4);
  });
  it('records a failed evaluation honestly and rejects empty output even if the judge says passed', async () => {
    const f = setup();
    f.setOutput('');
    const evidence = await f.test({
      actor: f.actor,
      candidate: f.skill.candidate!,
      examples: f.skill.examples,
      dependencies: [],
      operationKey: 'empty-test'
    });
    expect(evidence.passed).toBe(false);
    expect(evidence.results[0]!.passed).toBe(false);
  });
  it('does not turn model-generated evidence or a changed candidate into test results', async () => {
    const f = setup();
    f.skill.candidate!.snapshot['instruction'] = 'silently changed';
    await expect(
      f.test({
        actor: f.actor,
        candidate: f.skill.candidate!,
        examples: f.skill.examples,
        dependencies: [],
        operationKey: 'changed-test'
      })
    ).rejects.toMatchObject({ code: 'creator_candidate_changed' });
    expect(f.calls).toHaveLength(0);
  });
});
