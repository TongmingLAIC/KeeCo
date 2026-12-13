import { expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { createGenuiPlugin, InMemoryGenuiStore } from '@keeco/genui';
import { InMemorySessionStore } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import {
  AgentRunService,
  InMemoryRunStore,
  LocalTrustedTarget,
  buildExecutionBinding
} from '@keeco/agent-runtime';
import {
  NativeAgentTools,
  callDecisionFrom,
  createRunToolApprovalPolicy,
  createSessionApprovalPolicy
} from '@keeco/execution-plane';
import { permissionControl } from './helpers/permission-policy.js';

it('publishes the model-generated Baidu protocol through the real native tool ledger', async () => {
  const ctx = new Context();
  await ctx.plugin(createGenuiPlugin());
  try {
    const principal = {
      tenantId: 'personal',
      workspaceId: 'default',
      subject: { kind: 'user' as const, id: 'owner' },
      source: 'http-session' as const,
      delegatedBy: null
    };
    const sessionId = newEntityId();
    const sessions = new InMemorySessionStore();
    await sessions.createSession({
      sessionId,
      tenantId: principal.tenantId,
      workspaceId: principal.workspaceId,
      ownerType: 'human',
      ownerId: 'owner',
      title: 'Baidu',
      now: new Date()
    });
    ctx.genui.bindSession({
      store: sessions,
      surfaces: new InMemoryGenuiStore(),
      provenance: async () => 1
    });
    const store = new InMemoryRunStore();
    vi.spyOn(store, 'revalidateSessionRun').mockResolvedValue({ ok: true });
    const target = new NativeAgentTools({
      store,
      session: () => ({ genui: ctx.genui, delegations: {} as never, resources: {} as never })
    });
    await target.mountOwners(ctx);
    let step = 0;
    const service = new AgentRunService({
      approvalPolicy: callDecisionFrom(
        createRunToolApprovalPolicy(
          store,
          createSessionApprovalPolicy({ createdInSession: async () => false }),
          undefined,
          permissionControl
        )
      ),
      store,
      scope: principal,
      authority: 'test',
      targets: [
        new LocalTrustedTarget(
          {
            id: 'deterministic-genui-model',
            async generate() {
              return step++ === 0
                ? {
                    content: null,
                    toolCalls: [
                      {
                        id: 'provider-call',
                        name: 'genui.publish',
                        arguments: JSON.stringify({
                          protocol: 'baidu.search',
                          version: '1.0.0',
                          data: { query: '生成式 UI & Cordis' }
                        })
                      }
                    ]
                  }
                : { content: '可以在卡片中修改关键词并搜索。', toolCalls: [] };
            }
          },
          []
        ),
        target
      ],
      resolver: {
        async resolveForSubmission({ submission }) {
          return {
            ok: true,
            binding: buildExecutionBinding({
              principal,
              agent: null,
              model: null,
              tools: (submission.tools ?? []).map((capability) => ({
                capability,
                capabilityVersion: '1.0.0',
                plugin: null,
                operations: []
              })),
              skills: [],
              budget: { maxCalls: 6, maxAttemptsPerCall: 2, runDeadlineMs: 60000 },
              compilerVersion: 'test/v1',
              targetRequirements: {
                networkPolicy: null,
                deploymentTarget: null,
                sandboxProvider: null
              }
            })
          };
        }
      },
      revalidator: {
        async revalidateForDispatch() {
          return { ok: true };
        }
      }
    });
    const submitted = await service.submit(
      { idempotencyKey: 'baidu-card', prompt: '生成百度一下交互卡片', tools: ['genui.publish'] },
      {
        principal,
        sessionContext: {
          sessionId,
          sourceInputSeq: 1,
          policyRevision: 1,
          digest: 'test',
          sections: []
        }
      }
    );
    if (submitted.outcome !== 'created') throw new Error('run was not created');
    await service.dispatchAll();
    const call = (await store.listCalls(submitted.run.id)).find(
      (call) => call.capabilityId === 'genui.publish'
    );
    expect(call?.status, JSON.stringify((await store.getRun(submitted.run.id))?.failure)).toBe(
      'succeeded'
    );
    const result = call?.result as { surfaceId: string };
    expect(result.surfaceId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    const surface = await ctx.genui.get(
      { tenantId: 'personal' },
      { type: 'human', id: 'owner' },
      result.surfaceId
    );
    expect(surface).toMatchObject({
      sessionId,
      sourceCallId: call?.id,
      rendererKey: 'genui:baidu.search@1.0.0',
      components: [{ component: 'web_search', engine: 'baidu', query: '生成式 UI & Cordis' }]
    });
    await target.close();
  } finally {
    await ctx.fiber.dispose();
  }
});
