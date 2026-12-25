/**
 * US11 session input skill selection — admission-side gates:
 * - SessionService.submit: steer with skills refuses (execution options are
 *   next-turn only), skills reach the execution port's preflight verbatim,
 *   and skills join the payload digest (same token + different skills is a
 *   submission_conflict, never a silent replay).
 * - createAgentRunSessionExecutionPort.preflight: skill selection is a human
 *   consent surface (service lanes refuse with service_execution_grant_required),
 *   an installed-agent publication owns its skills
 *   (agent_publication_controls_skill_selection), and steering a sealed run
 *   may only subset its pinned skills (steer_cannot_expand_skill_authority).
 *
 * WRITTEN, NOT RUN — executed in the unified verification phase.
 */
import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { describe, expect, it } from 'vitest';
import {
  AgentRunService,
  InMemoryRunStore,
  buildExecutionBinding,
  modelSemanticDigest,
  type AgentSubmissionReference
} from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import {
  InMemorySessionAdmission,
  InMemorySessionStore,
  SessionService,
  createMemorySessionCore,
  type SessionActorRef,
  type SessionExecutionPort
} from '@keeco/session';

const TENANT = 'tenant-a';
const WORKSPACE = 'ws-1';

const actor: SessionActorRef = {
  type: 'human',
  id: 'u1',
  authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
};

/** Records every preflight call; fakes the ledger row like US03's twin. */
class RecordingPort implements SessionExecutionPort {
  readonly prefetched: {
    prompt: string;
    skills: readonly { skillId: string; revisionId: string }[] | undefined;
    agentId?: string | undefined;
    targetRunId?: string | undefined;
  }[] = [];

  async preflight(input: {
    prompt: string;
    skills?: readonly { skillId: string; revisionId: string }[];
    agentId?: string;
    targetRunId?: string;
  }) {
    this.prefetched.push({
      prompt: input.prompt,
      skills: input.skills,
      agentId: input.agentId,
      targetRunId: input.targetRunId
    });
    return { ok: true as const };
  }

  async submitRun(input: { kind: string }) {
    void input;
    return { outcome: 'created' as const, runId: 'run-skill-1' };
  }

  async cancelRun() {
    return true;
  }
}

interface Harness {
  service: SessionService;
  port: RecordingPort;
}

function harness(): Harness {
  const core = createMemorySessionCore();
  const store = new InMemorySessionStore(core);
  const admission = new InMemorySessionAdmission(core);
  const port = new RecordingPort();
  const service = new SessionService({ store, admission, execution: port });
  return { service, port };
}

async function draft(h: Harness): Promise<string> {
  const credential = await h.service.createDraft(TENANT, actor);
  return credential.submissionToken;
}

describe('SessionService skill admission (US11, in-memory twin)', () => {
  it('steer with skills refuses as an execution-option change', async () => {
    const h = harness();
    const token = await draft(h);
    const refused = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: token,
      text: '补充一下',
      kind: 'steer',
      skills: [{ skillId: 'skl_a', revisionId: 'srev_a' }]
    });
    expect(refused).toMatchObject({ ok: false, code: 'steer_execution_options_unsupported' });
  });

  it('advance carries the selections verbatim into the execution preflight', async () => {
    const h = harness();
    const token = await draft(h);
    const accepted = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: token,
      text: '用这两个技能处理文档',
      kind: 'advance',
      skills: [
        { skillId: 'skl_a', revisionId: 'srev_a' },
        { skillId: 'skl_b', revisionId: 'srev_b' }
      ]
    });
    expect(accepted.ok).toBe(true);
    expect(h.port.prefetched).toHaveLength(1);
    expect(h.port.prefetched[0]?.skills).toEqual([
      { skillId: 'skl_a', revisionId: 'srev_a' },
      { skillId: 'skl_b', revisionId: 'srev_b' }
    ]);
  });

  it('skills join the payload digest — a divergent replay conflicts', async () => {
    const h = harness();
    const token = await draft(h);
    const first = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: token,
      text: 'same text',
      kind: 'advance',
      skills: [{ skillId: 'skl_a', revisionId: 'srev_a' }]
    });
    expect(first.ok).toBe(true);
    // Identical payload replays the same receipt.
    const replay = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: token,
      text: 'same text',
      kind: 'advance',
      skills: [{ skillId: 'skl_a', revisionId: 'srev_a' }]
    });
    expect(replay.ok).toBe(true);
    if (first.ok && replay.ok) expect(replay.inputId).toBe(first.inputId);
    // Same token, different skill set: a conflict, never a silent replay.
    const conflict = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: token,
      text: 'same text',
      kind: 'advance',
      skills: [{ skillId: 'skl_a', revisionId: 'srev_a2' }]
    });
    expect(conflict).toMatchObject({ ok: false, code: 'submission_conflict' });
    // And omitting skills entirely is a different payload too.
    const omitted = await h.service.submit({ tenantId: TENANT, workspaceId: WORKSPACE }, actor, {
      submissionToken: token,
      text: 'same text',
      kind: 'advance'
    });
    expect(omitted).toMatchObject({ ok: false, code: 'submission_conflict' });
  });
});

describe('session run port skill gates (US11 human consent surface)', () => {
  const SCOPE = { tenantId: TENANT, workspaceId: WORKSPACE };
  const human: SessionActorRef = {
    type: 'human',
    id: 'u1',
    authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
  };
  const laneActor: SessionActorRef = {
    type: 'service',
    id: 'channel:session-telegram',
    authorityCeiling: { tenantId: TENANT, workspaceId: WORKSPACE }
  };

  function portHarness(
    options: {
      resolveAgent?: (tenantId: string, agentId: string) => Promise<AgentSubmissionReference>;
    } = {}
  ) {
    const runStore = new InMemoryRunStore();
    const runs = new AgentRunService({
      store: runStore,
      targets: [],
      authority: 'session-skill-preflight-test',
      scope: SCOPE,
      workerId: 'w1',
      makeId: (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2)}`
    });
    const port = createAgentRunSessionExecutionPort({
      recordedResults: recordedResultFacts,
      runs,
      runStore,
      workspaceId: WORKSPACE,
      nativeTools: [],
      ...(options.resolveAgent ? { resolveAgent: options.resolveAgent } : {})
    });
    return { port, runs, runStore };
  }

  it('a service lane cannot select skills — human consent surface only', async () => {
    const { port } = portHarness();
    const refused = await port.preflight({
      idempotencyKey: 'gate:service:with-skills',
      prompt: 'p',
      actor: laneActor,
      plugins: [],
      skills: [{ skillId: 'skl_lane', revisionId: 'srev_lane' }]
    });
    expect(refused).toMatchObject({ ok: false, reason: 'service_execution_grant_required' });
  });

  it('an installed-agent publication owns its skills; requests may not add pins', async () => {
    const { port } = portHarness({
      resolveAgent: async () => ({ agentId: 'ag-1', installationId: 'inst-ag-1' })
    });
    const refused = await port.preflight({
      idempotencyKey: 'gate:agent:with-skills',
      prompt: 'p',
      actor: human,
      plugins: [],
      agentId: 'ag-1',
      skills: [{ skillId: 'skl_extra', revisionId: 'srev_extra' }]
    });
    expect(refused).toMatchObject({
      ok: false,
      reason: 'agent_publication_controls_skill_selection'
    });
  });

  it('steering a sealed run may subset its pinned skills but never expand them', async () => {
    const { port, runs } = portHarness();
    const sessionId = 'sess-skill-1';
    const principal = {
      tenantId: TENANT,
      workspaceId: WORKSPACE,
      subject: { kind: 'user' as const, id: 'u1' },
      source: 'http-session' as const,
      delegatedBy: null
    };
    const modelFacts = {
      identifier: 'model-sealed',
      modelCatalogId: 'mc-sealed',
      routeId: 'route-sealed',
      providerId: 'provider-sealed',
      routeProtocol: 'openai.chat' as const,
      upstreamModelId: 'model-sealed',
      providerBaseUrl: 'https://sealed.invalid'
    };
    const sealed = buildExecutionBinding({
      principal,
      agent: null,
      tools: [],
      model: {
        ...modelFacts,
        semanticDigest: modelSemanticDigest(modelFacts)
      },
      skills: [
        {
          skillId: 'skl_sealed',
          revisionId: 'srev_sealed',
          revisionSourceDigest: `sha256:${'1'.repeat(64)}`,
          manifestDigest: `sha256:${'2'.repeat(64)}`,
          entryContentDigest: `sha256:${'3'.repeat(64)}`
        }
      ],
      budget: { maxCalls: 4, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 },
      targetRequirements: {
        deploymentTarget: null,
        networkPolicy: null,
        sandboxProvider: null
      },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const seeded = await runs.submit(
      {
        idempotencyKey: 'seed-skill-run-0001',
        prompt: 'seed'
      },
      {
        principal,
        sessionContext: {
          sessionId,
          sourceInputSeq: 1,
          policyRevision: 0,
          digest: 'sealed-history',
          sections: []
        },
        existingBinding: sealed
      }
    );
    if (seeded.outcome !== 'created') throw new Error('seed run was not created');
    const targetRunId = seeded.run.id;

    // The exact sealed selection passes the gate.
    const subset = await port.preflight({
      idempotencyKey: 'gate:steer:subset',
      prompt: 'p',
      actor: human,
      plugins: [],
      sessionId,
      targetRunId,
      skills: [{ skillId: 'skl_sealed', revisionId: 'srev_sealed' }]
    });
    expect(subset).toMatchObject({ ok: true });
    // A new skill, or a different revision of the sealed one, refuses.
    const expanded = await port.preflight({
      idempotencyKey: 'gate:steer:expanded',
      prompt: 'p',
      actor: human,
      plugins: [],
      sessionId,
      targetRunId,
      skills: [
        { skillId: 'skl_sealed', revisionId: 'srev_sealed' },
        { skillId: 'skl_other', revisionId: 'srev_other' }
      ]
    });
    expect(expanded).toMatchObject({ ok: false, reason: 'steer_cannot_expand_skill_authority' });
    const drifted = await port.preflight({
      idempotencyKey: 'gate:steer:drifted',
      prompt: 'p',
      actor: human,
      plugins: [],
      sessionId,
      targetRunId,
      skills: [{ skillId: 'skl_sealed', revisionId: 'srev_newer' }]
    });
    expect(drifted).toMatchObject({ ok: false, reason: 'steer_cannot_expand_skill_authority' });
  });
});
