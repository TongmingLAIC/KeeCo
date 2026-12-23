import { modelToolContributions } from '@keeco/plugins/model-routing';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import type { Pool } from 'pg';
import type { StorageEngine } from '@keeco/storage';
import type { RunRecord, RunStore } from '@keeco/agent-runtime';
import { catalogDetailTools, catalogSearchTools, type SessionCatalogItem } from '@keeco/contracts';
import {
  BUILTIN_OPERATION_BASELINE,
  builtinModule,
  builtinModules,
  builtinOperationTotal,
  migratedBuiltinModules,
  pendingBuiltinModules,
  type CapabilityPermissionPort
} from '@keeco/plugins/catalog';
import {
  knowledgeCapabilityDefinitions,
  knowledgeToolSchema,
  knowledgeTools
} from '@keeco/plugins/knowledge';
import { directoryCapabilityDefinitions, directoryTools } from '@keeco/plugins/directory';
import {
  automationCreatorNativeTools,
  automationCreatorTools,
  conversationAutomationSchema
} from '@keeco/automation';
import { interactionNativeTools } from '@keeco/plugins/interactions';
import { meetingToolContributions } from '@keeco/plugins/meeting';
import {
  agentRuntimeTools,
  searchToolCatalog,
  recordedEvidenceParameters,
  sessionRuntimeTools
} from '@keeco/plugins/sessions';
import { projectContextTools, projectManagementTools } from '@keeco/plugins/projects';
import { gitTools } from '@keeco/plugins/git';
import { sessionManagementTools } from '@keeco/plugins/session-management';
import { workflowAuthoringTools } from '@keeco/plugins/workflows';
import {
  peerFileNativeTools,
  createPeerSyncPlugin,
  createPeerHandoffPlugin,
  projectEnvironmentNativeTools,
  type ProjectEnvironmentToolsPort,
  projectProcessNativeTools
} from '@keeco/plugins/project-files';
import { projectFileNativeTools } from '@keeco/plugins/workspace-files';
import { memoryTools, memoryWriteToolSchema } from '@keeco/plugins/memory';
import { researchReportSchema, researchToolDefinitions } from '@keeco/plugins/research';
import {
  BROWSER_TOOL_WHITELIST,
  BROWSER_USE_CORDIS_PLUGIN,
  createBrowserUseCordisPlugin,
  createBrowserUseToolAccess
} from '@keeco/plugins/browser';
import {
  COMPUTER_TOOL_WHITELIST,
  COMPUTER_USE_CORDIS_PLUGIN,
  createComputerUseCordisPlugin,
  createComputerUseToolAccess
} from '@keeco/plugins/computer-use';
import {
  OFFICE_DEPLOYMENT_INSTALLATION,
  OFFICE_PLUGIN_KEY,
  isOfficeOperation
} from '@keeco/plugins/documents';
import { createOfficePlugin } from '@keeco/plugins/documents';
import { InMemoryDocumentStore } from '@keeco/document';
import { OFFICE_TOOLS } from '@keeco/office';
import { Context } from '@keeco/cordis';
import { skillCreatorTools, skillOptimizerTools, skillTools } from '@keeco/plugins/skills';
import {
  AGENT_CREATOR_COMMANDS,
  AGENT_OPTIMIZE_COMMANDS,
  agentAuthoringTools,
  agentCreatorTools,
  agentOptimizerTools
} from '@keeco/plugins/agents';

function runRecord(): RunRecord {
  return {
    id: 'run-1',
    input: {
      principal: {
        subject: { kind: 'user', id: 'user-1' },
        accountAuthentication: 'user-1'
      }
    }
  } as unknown as RunRecord;
}

function sessionRunRecord(): RunRecord {
  return {
    id: 'run-1',
    workspaceId: 'workspace-1',
    input: {
      principal: {
        subject: { kind: 'user', id: 'user-1' },
        tenantId: 'tenant-1',
        accountAuthentication: 'user-1'
      },
      sessionContext: { sessionId: 'session-1' }
    }
  } as unknown as RunRecord;
}

function permissions(scope: { kind: 'resources'; contextIds: string[] }): CapabilityPermissionPort {
  return {
    async assertCall() {
      return { scope };
    },
    async contexts() {
      return {
        contexts: [
          {
            id: 'user-1',
            tenantId: 'tenant-1',
            name: 'Tenant',
            kind: 'team',
            canRemember: true
          }
        ]
      };
    }
  };
}

describe('builtin module catalogue', () => {
  it('accounts for the full operation baseline without duplicate modules', () => {
    expect(builtinOperationTotal()).toBe(BUILTIN_OPERATION_BASELINE);
    const capabilities = builtinModules.flatMap((entry) => [...(entry.capabilities ?? [])]);
    expect(capabilities).toHaveLength(BUILTIN_OPERATION_BASELINE);
    expect(new Set(capabilities).size).toBe(capabilities.length);
    expect(new Set(builtinModules.map((entry) => entry.module)).size).toBe(builtinModules.length);
    expect(new Set(builtinModules.map((entry) => entry.entrypoint)).size).toBe(
      builtinModules.length
    );
    for (const entry of builtinModules) {
      const packageNames: Record<string, string> = {
        files: '@keeco/files',
        'desktop-files': '@keeco/plugins/system-shared/desktop-files',
        office: '@keeco/plugins/documents',
        computer: '@keeco/plugins/computer-use'
      };
      expect(entry.entrypoint).toBe(packageNames[entry.module] ?? `@keeco/plugins/${entry.module}`);
    }
  });

  it('binds the added operation ids to executable owner contributions and schemas', async () => {
    const additions = {
      sessions: [
        'session.targets',
        'session.delegation.events',
        'session.delegation.respond',
        'session.delegation.cancel',
        'session.continue.remote'
      ],
      meeting: ['meeting.transcript.read', 'meeting.transcript.wait', 'meeting.notes.update'],
      'project-files': [
        'device.files.devices',
        'device.files.grants',
        'device.files.list',
        'device.material.receive',
        'device.material.status',
        'device.material.resume',
        'device.material.abort',
        'device.sync.grants',
        'device.sync.pull',
        'device.sync.read',
        'device.sync.content',
        'device.sync.import',
        'device.handoff.grants',
        'device.handoff.receive',
        'device.handoff.status',
        'device.handoff.abort'
      ],
      skills: ['skill.list_installed', 'skill-hub.search', 'skill-hub.request_install']
    };
    const context = new Context();
    const attachSync = vi.fn(() => () => {});
    const attachHandoff = vi.fn(() => () => {});
    context.provide('peerConnections', { service: { attachSync, attachHandoff } } as never);
    const authorize = vi.fn(async () => {
      throw new Error('fixture_authority_refused');
    });
    const execute = vi.fn(async () => {
      throw new Error('fixture_owner_unexpected');
    });
    const sync: Parameters<typeof createPeerSyncPlugin>[0] = {
      execute,
      resources: execute,
      validateScope: execute,
      remote: execute
    };
    const handoff: Parameters<typeof createPeerHandoffPlugin>[0] = {
      execute,
      validateScope: execute,
      remote: execute
    };
    const syncFiber = context.plugin(createPeerSyncPlugin(sync, authorize));
    const handoffFiber = context.plugin(createPeerHandoffPlugin(handoff, authorize));
    await Promise.all([syncFiber, handoffFiber]);
    try {
      const owners = {
        sessions: sessionRuntimeTools({ resolve: () => null, interactions: [] }),
        meeting: meetingToolContributions(() => null),
        'project-files': [
          ...peerFileNativeTools(
            { execute } as unknown as Parameters<typeof peerFileNativeTools>[0],
            authorize
          ),
          ...context.peerSync.tools,
          ...context.peerHandoff.tools
        ],
        skills: skillTools({
          installedSkillCatalog: async () => {
            throw new Error('fixture_authority_refused');
          },
          skillHub: async () => null
        })
      };
      expect(attachSync).toHaveBeenCalledWith(sync);
      expect(attachHandoff).toHaveBeenCalledWith(handoff);
      expect(Object.values(additions).flat()).toHaveLength(27);
      for (const module of ['sessions', 'meeting', 'project-files', 'skills'] as const) {
        const registered = builtinModule(module)!;
        const actual = owners[module].filter((tool) => additions[module].includes(tool.id));
        expect(actual.map((tool) => tool.id).sort()).toEqual([...additions[module]].sort());
        expect(new Set(owners[module].map((tool) => tool.id)).size).toBe(owners[module].length);
        for (const tool of actual) {
          expect(registered.capabilities).toContain(tool.id);
          expect(tool.schema.safeParse(null).success).toBe(false);
          expect(tool.run).toBeTypeOf('function');
          await expect(tool.run({}, runRecord())).rejects.toThrow();
        }
      }
      expect(execute).not.toHaveBeenCalled();
      expect(authorize).not.toHaveBeenCalled();
    } finally {
      await Promise.all([syncFiber.dispose(), handoffFiber.dispose()]);
    }
  });

  it('marks migrated modules as owner-complete and leaves pending loaders refusing', async () => {
    const migrated = migratedBuiltinModules();
    expect(migrated.map((entry) => entry.module)).toEqual([
      'authoring',
      'files',
      'knowledge',
      'directory',
      'sessions',
      'meeting',
      'model-routing',
      'interactions',
      'session-management',
      'projects',
      'office',
      'workspace-files',
      'desktop-files',
      'project-files',
      'git',
      'shell',
      'workflows',
      'skills',
      'agents',
      'browser',
      'computer',
      'research',
      'websearch',
      'memory',
      'automation'
    ]);
    for (const entry of migrated) {
      expect(entry.owner).toBe(
        entry.module === 'desktop-files'
          ? 'packages/plugins/src/modules/system-shared/desktop-files.ts'
          : ['automation', 'files'].includes(entry.module)
            ? `packages/${entry.module}`
            : `packages/plugins/src/modules/${entry.module}`
      );
      expect(entry.capabilities?.length).toBe(entry.operationCount);
      await expect(entry.load()).resolves.toBeTypeOf('object');
    }
    for (const entry of pendingBuiltinModules()) {
      await expect(entry.load()).rejects.toThrow(`builtin_module_not_migrated:${entry.module}`);
    }
    expect(builtinModule('missing')).toBeUndefined();
  });

  it('keeps historical capability ids and schemas stable', () => {
    expect(knowledgeCapabilityDefinitions.map((entry) => entry.id)).toEqual([
      'knowledge.search',
      'knowledge.bases.search',
      'knowledge.sources.read'
    ]);
    expect(directoryCapabilityDefinitions.map((entry) => entry.id)).toEqual([
      'organization.people.search',
      'organization.teams.search'
    ]);
    expect(knowledgeToolSchema('knowledge.sources.read').safeParse({ baseId: 'x' }).success).toBe(
      false
    );
    expect(
      knowledgeToolSchema('knowledge.search').safeParse({ query: 'q', limit: 20, offset: 0 })
        .success
    ).toBe(true);
  });
});

describe('builtin knowledge tools', () => {
  it('requires a query for knowledge.search before touching a base', async () => {
    const knowledge = {
      get: vi.fn(),
      retrieve: vi.fn()
    } as never;
    const engine = { query: vi.fn() } as unknown as StorageEngine;
    const tool = knowledgeTools({
      engine,
      permissions: permissions({ kind: 'resources', contextIds: ['user-1'] }),
      knowledge
    }).find((entry) => entry.id === 'knowledge.search')!;
    await expect(
      tool.run({ query: '', limit: 20, offset: 0 }, runRecord(), new AbortController().signal, {
        callId: 'call-1'
      })
    ).rejects.toThrow('knowledge_query_required');
    expect(engine.query).not.toHaveBeenCalled();
  });
});

describe('builtin interaction tools', () => {
  it('keeps the historical interaction operations and their side effects', () => {
    const tools = interactionNativeTools(() => null);
    expect(tools.map((entry) => entry.id)).toEqual([
      'session.question',
      'genui.catalog',
      'genui.publish'
    ]);
    expect(tools.map((entry) => entry.sideEffect)).toEqual(['idempotent', undefined, 'idempotent']);
  });

  it('fails closed without a session context before reaching GenUI', async () => {
    const list = vi.fn();
    const tools = interactionNativeTools(() => ({ genui: { list } }) as never);
    await expect(tools[1]!.run({}, runRecord())).rejects.toThrow('session_tool_context_required');
    expect(list).not.toHaveBeenCalled();
  });
});

describe('builtin session runtime tools', () => {
  const sessions = () =>
    sessionRuntimeTools({
      resolve: () => null,
      interactions: interactionNativeTools(() => null)
    });

  it('resolves fixed session links and project material references only through their own authority', async () => {
    const resources = {
      read: vi.fn(async () => ({ bytes: Buffer.from('linked'), digest: 'digest' }))
    };
    const readProjectMaterial = vi.fn(async () => ({
      materialId: 'material',
      pinnedVersion: 2,
      text: 'pinned'
    }));
    const tool = sessionRuntimeTools({
      resolve: () => ({ resources, readProjectMaterial }) as never,
      interactions: []
    }).find((entry) => entry.id === 'session.resource.read')!;
    const read = (input: Record<string, unknown>) =>
      tool.run(tool.schema.parse(input), sessionRunRecord(), undefined, { callId: 'read' });
    expect(tool.schema.safeParse({ resourceId: 'resource' }).success).toBe(false);
    expect(tool.schema.safeParse({ versionRef: 'v2' }).success).toBe(false);
    expect(
      tool.schema.safeParse({ materialId: 'material', resourceId: 'resource', versionRef: 'v2' })
        .success
    ).toBe(false);
    await expect(read({ materialId: 'material' })).resolves.toMatchObject({
      pinnedVersion: 2,
      text: 'pinned'
    });
    expect(readProjectMaterial).toHaveBeenCalledWith({
      actor: { tenantId: 'tenant-1', userId: 'user-1' },
      sessionId: 'session-1',
      materialId: 'material',
      offset: 0
    });
    expect(resources.read).not.toHaveBeenCalled();
    readProjectMaterial.mockRejectedValueOnce(new Error('material_removed'));
    await expect(read({ materialId: 'material' })).rejects.toThrow('material_removed');
    await expect(read({ resourceId: 'resource', versionRef: 'v2' })).resolves.toMatchObject({
      text: 'linked',
      versionRef: 'v2'
    });
    expect(resources.read).toHaveBeenCalledTimes(1);
  });

  it.each(['session.resource.read', 'project.material.read'])(
    'rechecks the pinned material and digest before replaying %s',
    async (tool) => {
      const fixed = {
        materialId: 'material',
        documentId: 'doc',
        pinnedVersion: 1,
        digest: 'pinned'
      };
      const readProjectMaterial = vi.fn(async () => fixed);
      const evidence = {
        callId: 'read-material',
        tool,
        arguments: { encoding: 'stored-json' as const, content: '{"materialId":"material"}' },
        result: {
          encoding: 'stored-json' as const,
          content: JSON.stringify({ ...fixed, text: 'original' })
        }
      };
      const lookup = agentRuntimeTools({
        store: { listCalls: async () => [], readToolEvidence: async () => evidence },
        catalog: { describeCapability: () => null },
        resourceAccess: () => ({ resources: {} as never, readProjectMaterial })
      }).find((entry) => entry.id === 'agent.result')!;
      const replay = () =>
        lookup.run({ callId: evidence.callId, part: 'result' }, sessionRunRecord());
      await expect(replay()).resolves.toMatchObject({ callId: evidence.callId });
      readProjectMaterial.mockResolvedValueOnce({ ...fixed, pinnedVersion: 2 });
      await expect(replay()).rejects.toThrow('resource_evidence_source_changed');
      readProjectMaterial.mockRejectedValueOnce(new Error('material_removed'));
      await expect(replay()).rejects.toThrow('material_removed');
    }
  );

  it('preserves the existing session operation order with meeting tools supplied separately', () => {
    expect(builtinModule('meeting')?.capabilities).toEqual([
      'meeting.transcript.read',
      'meeting.transcript.wait',
      'meeting.notes.update'
    ]);
    expect(builtinModules.flatMap((entry) => entry.capabilities ?? [])).not.toContain(
      'session.meeting.read'
    );
    expect(sessions().map((entry) => entry.id)).toEqual([
      'session.member.result',
      'agent.executePlan',
      'session.prompt',
      'intent.suggest',
      'session.attachment.read',
      'session.evidence.read',
      'session.question',
      'genui.catalog',
      'genui.publish',
      'session.targets',
      'session.delegation.cancel',
      'session.delegation.events',
      'session.delegation.respond',
      'session.continue.remote',
      'catalog.consult',
      'session.delegate',
      'catalog.result',
      'session.delegations',
      'session.surface.publish',
      'session.resource.read',
      'session.resource.link',
      'session.title'
    ]);
  });

  it('requires a bound goal owner for goal reports while allowing ordinary final replies', async () => {
    const read = vi.fn(async () => null);
    const finish = agentRuntimeTools({
      store: { listCalls: async () => [], readToolEvidence: read },
      catalog: { describeCapability: () => null }
    }).find((tool) => tool.id === 'agent.finish')!;
    const run = sessionRunRecord();
    await expect(
      finish.run(
        {
          status: 'completed',
          summary: 'Done',
          goalCompletion: {
            objective: 'Original goal',
            summary: 'Done',
            criteria: [{ requirement: 'Verified', callIds: ['source'] }]
          }
        },
        run
      )
    ).rejects.toThrow('goal_completion_context_unavailable');
    expect(read).not.toHaveBeenCalled();
    await expect(finish.run({ status: 'completed', summary: 'Answer' }, run)).resolves.toEqual({
      status: 'completed',
      summary: 'Answer'
    });
  });

  it('keeps the runtime operations and their side effects', () => {
    const agents = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null }
    });
    expect(agents.map((entry) => entry.id)).toEqual([
      ...catalogSearchTools,
      ...catalogDetailTools,
      'tools.load',
      'agent.plan',
      'agent.finish',
      'agent.result'
    ]);
    expect(agents.map((entry) => entry.sideEffect)).toEqual([
      ...catalogSearchTools.map(() => 'none'),
      ...catalogDetailTools.map(() => 'none'),
      'none',
      undefined,
      undefined,
      'none'
    ]);
  });

  it('requires a final answer or checkpoint reuse at agent.finish dispatch time', () => {
    const finish = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null }
    }).find((tool) => tool.id === 'agent.finish')!;
    // The runtime refusal finish_summary_required is now a readable schema violation.
    const empty = finish.schema.safeParse({ status: 'completed' });
    expect(empty.success).toBe(false);
    if (!empty.success) expect(empty.error.issues[0]?.message).toContain('Supply summary');
    expect(finish.schema.safeParse({ status: 'completed', summary: 'Done' }).success).toBe(true);
    expect(
      finish.schema.safeParse({ status: 'completed', reuseCheckpointReply: true }).success
    ).toBe(true);
  });

  it('uses the latest native plan to validate completion indexes without inventing legacy driver state', async () => {
    const steps = [
      { text: 'Read', status: 'completed' },
      { text: 'Verify', status: 'in_progress' }
    ];
    const store = {
      listCalls: async () => [],
      listNativeToolResults: vi.fn<NonNullable<RunStore['listNativeToolResults']>>(async () => [
        {
          callId: 'older',
          tool: 'agent.plan',
          arguments: { steps: steps.slice(0, 1) },
          value: { steps: steps.slice(0, 1) },
          recordedAt: new Date('2026-10-21')
        },
        {
          callId: 'newer',
          tool: 'agent.plan',
          arguments: { steps },
          value: { steps },
          recordedAt: new Date('2026-10-22')
        }
      ])
    };
    const tools = agentRuntimeTools({ store, catalog: { describeCapability: () => null } });
    const run = sessionRunRecord();
    const finish = tools.find((tool) => tool.id === 'agent.finish')!;
    await expect(finish.run({ status: 'completed', summary: 'Done' }, run)).rejects.toThrow(
      'remaining plan steps'
    );
    await expect(
      finish.run({ status: 'completed', summary: 'Done', completedStepIndexes: [2] }, run)
    ).rejects.toThrow('current plan');
    await expect(
      finish.run({ status: 'completed', summary: 'Done', completedStepIndexes: [1] }, run)
    ).resolves.toMatchObject({
      steps: [
        { text: 'Read', status: 'completed' },
        { text: 'Verify', status: 'completed' }
      ]
    });
    expect(steps[1]!.status).toBe('in_progress');
    expect(store.listNativeToolResults).toHaveBeenCalledWith(run.id, [
      'agent.plan',
      'agent.finish'
    ]);
    const completed = {
      callId: 'finished',
      tool: 'agent.finish',
      arguments: { completedStepIndexes: [1] },
      value: {
        status: 'completed',
        steps: steps.map((step) => ({ ...step, status: 'completed' }))
      },
      recordedAt: new Date('2026-10-22T01:00:00Z')
    };
    // A later blocked finish must not replace the verified completion projection.
    const blocked = {
      ...completed,
      callId: 'blocked',
      value: { status: 'blocked', steps },
      recordedAt: new Date('2026-10-22T02:00:00Z')
    };
    const calls = await store.listNativeToolResults(run.id);
    store.listNativeToolResults.mockResolvedValue([...calls, completed, blocked]);
    const readPlan = tools.find((tool) => tool.id === 'agent.plan')!;
    await expect(readPlan.run({}, run)).resolves.toEqual({ steps: completed.value.steps });
    await expect(finish.run({ status: 'completed', summary: 'Done' }, run)).resolves.toMatchObject({
      status: 'completed'
    });
  });

  it('preserves the local edit scope until a revised plan explains a dropped target', async () => {
    const prior = [
      { text: 'Update both callers', status: 'in_progress', editPaths: ['a.ts', 'b.ts'] }
    ];
    const store = {
      listCalls: async () => [],
      listNativeToolResults: async () => [
        {
          callId: 'tool:p',
          tool: 'agent.plan',
          arguments: { steps: prior },
          value: { steps: prior },
          recordedAt: new Date()
        }
      ]
    };
    const tools = agentRuntimeTools({ store, catalog: { describeCapability: () => null } });
    const plan = tools.find((tool) => tool.id === 'agent.plan')!;
    const run = sessionRunRecord();
    const steps = [
      { text: 'Update shared implementation', status: 'completed', editPaths: ['a.ts'] }
    ];
    await expect(plan.run({ steps }, run)).rejects.toThrow('b.ts');
    await expect(
      plan.run({ steps, changeReason: 'b.ts delegates to a.ts and needs no change.' }, run)
    ).resolves.toEqual({ steps });
    expect(
      plan.schema.safeParse({ steps: [{ ...steps[0], editPaths: ['../b.ts'] }] }).success
    ).toBe(false);
  });

  it('fails closed without a Session host or model operation owner', async () => {
    const prompt = sessions().find((entry) => entry.id === 'session.prompt')!;
    await expect(
      prompt.run({ question: 'Which goal?', choices: ['a', 'b'] }, sessionRunRecord(), undefined, {
        callId: 'call-session'
      })
    ).rejects.toThrow('session_tool_context_required');
    const media = modelToolContributions(() => null).find((entry) => entry.id === 'model.media')!;
    await expect(
      media.run(
        { model: 'image-1', protocol: 'openai.images.generations', parameters: {} },
        sessionRunRecord(),
        undefined,
        { callId: 'call-media' }
      )
    ).rejects.toThrow('media_gateway_unavailable');
    const title = sessionRuntimeTools({ resolve: () => ({}) as never, interactions: [] }).find(
      (entry) => entry.id === 'session.title'
    )!;
    await expect(
      title.run({ title: 'Title' }, sessionRunRecord(), undefined, {
        callId: 'call-title'
      })
    ).rejects.toThrow('session_title_unavailable');
  });

  it('accepts a role alongside tracked sources without mixing caller-supplied data into the snapshot', async () => {
    const submit = vi.fn(async () => ({
      delegationId: 'step',
      state: 'pending',
      childRunId: null
    }));
    const delegate = sessionRuntimeTools({
      resolve: () => ({ revisionTasks: { submit } }) as never,
      interactions: []
    }).find((tool) => tool.id === 'session.delegate')!;
    const source = { kind: 'project-file', path: 'results.csv' };
    const run = sessionRunRecord();
    await delegate.run(
      { task: '计算正确率', sources: [source], context: { role: '数据提取' }, resourceKeys: [] },
      run,
      undefined,
      { callId: 'extract' }
    );
    expect(submit).toHaveBeenCalledWith(run, 'extract', {
      task: '数据提取\n计算正确率',
      sources: [source],
      dependsOn: []
    });
    await expect(
      delegate.run(
        { task: '分析', sources: [source], context: { cachedText: '旧数据' } },
        run,
        undefined,
        { callId: 'stale' }
      )
    ).rejects.toThrow();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('reads the last recorded plan without inventing one', async () => {
    const plan = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null }
    }).find((entry) => entry.id === 'agent.plan')!;
    await expect(plan.run({}, runRecord())).resolves.toEqual({ steps: [] });
  });

  it('lists actual source references with pagination, current authorization and honest receipt status', async () => {
    let officeAllowed = true;
    const entries = [
      {
        callId: 'tool:passed',
        tool: 'project.process.run',
        value: { status: 'completed', sourceCurrent: true, result: { exitCode: 0 } }
      },
      {
        callId: 'tool:failed',
        tool: 'project.process.run',
        value: { status: 'completed', sourceCurrent: true, result: { exitCode: 1 } }
      },
      {
        callId: 'tool:office',
        tool: 'office.use',
        value: { secret: 'office contents must not be listed' }
      },
      {
        callId: 'tool:memory',
        tool: 'memory.read',
        value: { secret: 'revoked memory must not be listed' }
      },
      { callId: 'tool:copy', tool: 'agent.result', value: { content: 'copied source' } }
    ];
    const store = {
      listCalls: vi.fn(async () => []),
      listNativeToolResults: vi.fn(async () =>
        entries.map((entry, index) => ({
          ...entry,
          arguments: {},
          recordedAt: new Date(1000 - index)
        }))
      ),
      readToolEvidence: vi.fn(async (runId: string, callId: string) => {
        expect(runId).toBe(runRecord().id);
        const entry = entries.find((item) => item.callId === callId);
        return entry
          ? {
              callId,
              tool: entry.tool,
              arguments: null,
              result: { content: JSON.stringify(entry.value), encoding: 'stored-json' as const }
            }
          : null;
      })
    };
    const tool = agentRuntimeTools({
      store,
      catalog: { describeCapability: () => null },
      officeRunEvidence: () => ({
        authorize: async () => {
          if (!officeAllowed) throw new Error('revoked');
        }
      }),
      memoryEvidence: async () => {
        throw new Error('revoked');
      }
    }).find((entry) => entry.id === 'agent.result')!;
    const first = await tool.run(tool.schema.parse({ part: 'index', limit: 1 }), runRecord());
    expect(first).toEqual({
      part: 'index',
      rangeUnit: 'entries',
      offset: 0,
      nextOffset: 1,
      calls: [
        {
          callId: 'tool:passed',
          tool: 'project.process.run',
          recordedAt: new Date(1000).toISOString(),
          goalEvidenceEligible: true,
          goalObservationEligible: true
        }
      ]
    });
    const rest = await tool.run(tool.schema.parse({ part: 'index', offset: 1 }), runRecord());
    expect(rest).toMatchObject({
      nextOffset: null,
      calls: [
        { callId: 'tool:failed', goalEvidenceEligible: false, goalObservationEligible: true },
        { callId: 'tool:office', goalEvidenceEligible: true }
      ]
    });
    expect(JSON.stringify(rest)).not.toMatch(/contents|secret|tool:memory|tool:copy/);
    officeAllowed = false;
    const revoked = await tool.run(tool.schema.parse({ part: 'index' }), runRecord());
    expect(JSON.stringify(revoked)).not.toContain('tool:office');
    for (const input of [
      {},
      { part: 'index', callId: 'tool:passed' },
      { part: 'index', maxCharacters: 5 },
      { callId: 'tool:passed', limit: 5 },
      { part: 'index', limit: 51 }
    ])
      expect(tool.schema.safeParse(input).success).toBe(false);
    const stopped = new AbortController();
    stopped.abort();
    const before = store.listNativeToolResults.mock.calls.length;
    await expect(
      tool.run(tool.schema.parse({ part: 'index' }), runRecord(), stopped.signal)
    ).rejects.toThrow();
    expect(store.listNativeToolResults.mock.calls).toHaveLength(before);
  });

  it('keeps visible resources separate from callable operations', async () => {
    const products = [
      {
        kind: 'plugin',
        id: 'ready-plugin',
        status: 'ready',
        providerKey: '@example/plugin',
        nativeOperations: ['example.read']
      },
      { kind: 'skill', id: 'not-installed-skill', status: 'not-installed' },
      { kind: 'mcp', id: 'not-configured-mcp', status: 'setup-required' },
      { kind: 'mcp', id: 'selected-mcp', status: 'ready', providerKey: '@example/mcp' },
      { kind: 'mcp', id: 'second-mcp', status: 'ready', providerKey: '@example/mcp' },
      { kind: 'agent', id: 'installed-agent', status: 'ready' },
      { kind: 'workflow', id: 'installed-workflow', status: 'ready' },
      { kind: 'model', id: 'available-model', status: 'ready' }
    ] as const;
    const searchAssets = vi.fn(async () => ({
      items: products.map((product) => ({
        ...product,
        name: product.id,
        description: '',
        url: '/market'
      })),
      hasMore: false,
      unavailableSources: []
    }));
    const denied = new Set<string>();
    const tools = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: {
        describeCapability: () => null,
        searchAssets,
        async filterDiscoverable(_run, ids) {
          return new Set(ids.filter((id) => !denied.has(id)));
        }
      }
    });
    const searches = tools.filter((tool) => catalogSearchTools.includes(tool.id));
    const load = tools.find((tool) => tool.id === 'tools.load')!;
    const invoke = async (run: RunRecord) => {
      const results = await Promise.all(
        searches.map((search) => search.run({ query: 'example' }, run))
      );
      return results.flatMap((result) => result.items as SessionCatalogItem[]);
    };
    const unbound = await invoke(runRecord());
    expect(unbound).toMatchObject(products.map(({ kind, id, status }) => ({ kind, id, status })));
    for (const item of unbound) {
      expect(item).not.toHaveProperty('use');
      expect(item).not.toHaveProperty('additionalUses');
    }
    const bound = {
      ...runRecord(),
      binding: {
        tools: [
          { capability: 'example.read' },
          {
            capability: 'mcp.example.echo',
            sessionPlugin: { installationId: 'selected-mcp' },
            sessionPluginProduct: { packageKey: '@example/mcp' }
          },
          { capability: 'catalog.consult' }
        ],
        catalogCandidates: [{ kind: 'agent', id: 'installed-agent' }]
      }
    } as unknown as RunRecord;
    const result = await invoke(bound);
    expect(result).toMatchObject([
      { id: 'ready-plugin', use: { tool: 'tools.load', names: ['example.read'] } },
      { id: 'not-installed-skill' },
      { id: 'not-configured-mcp' },
      { id: 'selected-mcp', use: { tool: 'tools.load', names: ['mcp.example.echo'] } },
      { id: 'second-mcp' },
      { id: 'installed-agent', use: { tool: 'catalog.consult' } },
      { id: 'installed-workflow' },
      { id: 'available-model' }
    ]);
    expect(result.find((item) => item.id === 'second-mcp')).not.toHaveProperty('use');
    const operations = Array.from({ length: 45 }, (_, n) => 'mcp.example.tool' + n);
    const many = await invoke({
      ...bound,
      binding: {
        ...bound.binding!,
        tools: operations.map((capability) => ({ ...bound.binding!.tools[1]!, capability }))
      }
    });
    const item = many.find((entry) => entry.id === 'selected-mcp');
    if (item?.use?.tool !== 'tools.load') throw new Error('Missing tools.load recommendation');
    const loads = [item.use, ...(item.additionalUses ?? [])];
    for (const { names } of loads) expect(load.schema.parse({ names })).toEqual({ names });
    // The first batch is small: one step should not pay for a whole product's definitions.
    expect(loads.map((entry) => entry.names.length)).toEqual([8, 20, 17]);
    expect(loads.flatMap((entry) => entry.names)).toEqual(operations);
    denied.add('example.read');
    denied.add('mcp.example.echo');
    denied.add('catalog.consult');
    expect(JSON.stringify(await invoke(bound))).not.toContain('"use"');
  });

  it('guides the next action after an empty search or rediscovery in an authorized run', async () => {
    const store = {
      listCalls: async () => [],
      listNativeDiscoveredTools: vi.fn(async (_runId: string): Promise<string[]> => [])
    };
    const search = agentRuntimeTools({ store, catalog: { describeCapability: () => null } }).find(
      (tool) => tool.id === 'tools.load'
    )!;
    const run = {
      ...runRecord(),
      executionKind: 'harness',
      binding: { tools: [{ capability: 'office.listthemes' }] }
    } as unknown as RunRecord;
    const invoke = (query: string) => search.run(search.schema.parse({ query }), run);
    await expect(invoke('listthemes')).resolves.toMatchObject({ nextTool: 'office.listthemes' });
    store.listNativeDiscoveredTools.mockResolvedValue(['office.listthemes']);
    await expect(invoke('listthemes')).resolves.toMatchObject({
      loadedTools: ['office.listthemes'],
      nextTool: 'office.listthemes'
    });
    await expect(invoke('missing')).resolves.toMatchObject({
      loadedTools: [],
      nextAction: expect.stringContaining('No matching operation is loaded')
    });
  });

  it('keeps incidental schema matches out of default purpose discovery, with explicit broader search available', () => {
    const catalog = [
      { id: 'session.attachment.read', description: 'Read attachment pages' },
      {
        id: 'example.create',
        description: 'Create an example',
        inputSchema: { properties: { attachment: {} } }
      }
    ];
    expect(searchToolCatalog(catalog, { query: 'attachment' })).toMatchObject({
      loadedTools: ['session.attachment.read'],
      hasMore: true
    });
    expect(searchToolCatalog(catalog, { query: 'attachment', limit: 5 }).loadedTools).toHaveLength(
      2
    );
    expect(searchToolCatalog(catalog.slice(1), { query: 'attachment' }).loadedTools).toEqual([
      'example.create'
    ]);
  });

  it('loads a uniquely named operation even when the model adds a format and result limit', () => {
    const catalog = [
      { id: 'office.listthemes', description: 'List Office themes' },
      { id: 'office.setdefaults', description: 'Choose a theme from listthemes' },
      { id: 'office.use', description: 'Office operations including listthemes' }
    ];
    expect(
      searchToolCatalog(catalog, { names: ['listthemes', 'office.listthemes'] }).loadedTools
    ).toEqual(['office.listthemes']);
    expect(() =>
      searchToolCatalog([...catalog, { id: 'other.listthemes' }], { names: ['listthemes'] })
    ).toThrow('Only tools currently available');
    expect(searchToolCatalog(catalog, { query: 'listthemes' })).toMatchObject({
      loadedTools: ['office.listthemes'],
      hasMore: true
    });
    expect(
      searchToolCatalog(catalog, { query: 'Office listthemes PPTX', limit: 2 }).loadedTools
    ).toEqual(['office.listthemes']);
  });

  it('reads the exact original result across default pages and rejects a changed digest', async () => {
    const original = { text: '汉🙂'.repeat(3200) };
    const tool = agentRuntimeTools({
      store: {
        listCalls: async () => [],
        listNativeToolResults: async () => [
          {
            callId: 'tool:large',
            tool: 'project.process.run',
            arguments: {},
            value: original,
            recordedAt: new Date(0)
          }
        ]
      },
      catalog: { describeCapability: () => null }
    }).find((entry) => entry.id === 'agent.result')!;
    const read = (range: Record<string, unknown>) =>
      tool.run(tool.schema.parse({ callId: 'tool:large', ...range }), runRecord());
    const first = await read({});
    expect(first).toMatchObject({
      offset: 0,
      nextOffset: 4096,
      totalCharacters: JSON.stringify(original).length
    });
    const second = await read({
      offset: first.nextOffset,
      expectedDigest: first.contentDigest,
      maxCharacters: 20000
    });
    expect(second).toMatchObject({ nextOffset: null, contentDigest: first.contentDigest });
    expect(String(first.content) + String(second.content)).toBe(JSON.stringify(original));
    await expect(
      read({ offset: 4096, expectedDigest: 'sha256:' + '0'.repeat(64) })
    ).rejects.toThrow('tool_evidence_digest_mismatch');
  });

  it('pages authorized Office catalog receipts without losing their original content or historical ranges', async () => {
    const value = { templates: [{ name: 'catalog'.repeat(700) }] };
    const authorize = vi.fn(async () => {});
    const tool = agentRuntimeTools({
      store: {
        listCalls: async () => [],
        readToolEvidence: async () => ({
          callId: 'tool:catalog',
          tool: 'office.use',
          arguments: {
            content: JSON.stringify({ operation: 'listthemes' }),
            encoding: 'stored-json'
          },
          result: { content: JSON.stringify(value), encoding: 'stored-json' }
        })
      },
      catalog: { describeCapability: () => null },
      officeRunEvidence: () => ({ authorize })
    }).find((entry) => entry.id === 'agent.result')!;
    const read = (range: Record<string, unknown>) =>
      tool.run(tool.schema.parse({ callId: 'tool:catalog', ...range }), runRecord());
    const first = await read({});
    const next = await read({
      offset: first.nextOffset,
      maxCharacters: 10000,
      expectedDigest: first.contentDigest
    });
    expect(first.nextOffset).toBe(768);
    expect(next.nextOffset).toBe(2304);
    expect(String(first.content) + String(next.content)).toBe(JSON.stringify(value).slice(0, 2304));
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(recordedEvidenceParameters({}, first)).toEqual({ maxCharacters: 768 });
    expect(recordedEvidenceParameters({ maxCharacters: 10000 }, next)).toEqual({
      maxCharacters: 1536
    });
    expect(recordedEvidenceParameters({}, { ...first, nextOffset: 4096 })).toEqual({});
  });

  it('refuses an unknown result call and only loads approved tool names', async () => {
    const result = agentRuntimeTools({
      store: { listCalls: async () => [] },
      catalog: { describeCapability: () => null }
    }).find((entry) => entry.id === 'agent.result')!;
    await expect(result.run({ callId: 'missing' }, runRecord())).rejects.toThrow(
      'tool_result_not_found'
    );
    const catalog = [{ id: 'session.prompt', description: 'Ask one question' }];
    expect(searchToolCatalog(catalog, { names: ['session.prompt'] })).toEqual({
      toolDiscovery: 'catalog-v2',
      loadedTools: ['session.prompt'],
      hasMore: false
    });
    expect(() => searchToolCatalog(catalog, { names: ['session.delegate'] })).toThrow(
      'Only tools currently available for this run can be discovered.'
    );
  });
});

describe('builtin project and session management tools', () => {
  it('publishes the two disjoint management surfaces', () => {
    const sessions = sessionManagementTools(() => undefined);
    expect(sessions.map((entry) => entry.id)).toEqual([
      'session.current',
      'session.search',
      'session.read',
      'session.messages.read',
      'session.status',
      'session.create',
      'session.update',
      'session.archive',
      'session.restore',
      'session.project.assign'
    ]);
    expect(sessions.map((entry) => entry.sideEffect)).toEqual([
      'none',
      'none',
      'none',
      'none',
      'none',
      'idempotent',
      'idempotent',
      'idempotent',
      'idempotent',
      'idempotent'
    ]);
    const projects = projectManagementTools(() => undefined);
    expect(projects.map((entry) => entry.id)).toEqual([
      'project.search',
      'project.read',
      'project.create',
      'project.update',
      'project.archive',
      'project.restore',
      'project.materials.list',
      'project.materials.add',
      'project.materials.remove'
    ]);
  });

  it('keeps the project reads and git operations with their side effects', () => {
    const context = projectContextTools(() => null);
    expect(context.map((entry) => entry.id)).toEqual(['project.sessions.search']);
    const git = gitTools(() => null);
    expect(git.map((entry) => entry.id)).toEqual([
      'git.review',
      'git.index_update',
      'git.commit_staged',
      'git.branch_change',
      'git.conflict_resolve',
      'git.operation',
      'git.status',
      'git.diff',
      'git.log',
      'git.commit'
    ]);
    expect(git.map((entry) => entry.sideEffect)).toEqual([
      'none',
      'external-unknown',
      'external-unknown',
      'external-unknown',
      'external-unknown',
      'external-unknown',
      'none',
      'none',
      'none',
      'external-unknown'
    ]);
  });

  it('fails closed without the management service', async () => {
    const tool = sessionManagementTools(() => undefined).find(
      (entry) => entry.id === 'session.current'
    )!;
    await expect(tool.run({}, runRecord(), undefined, { callId: 'call-manage' })).rejects.toThrow(
      '项目与会话管理暂不可用。'
    );
    const write = projectManagementTools(() => undefined).find(
      (entry) => entry.id === 'project.create'
    )!;
    await expect(
      write.run({ name: 'Project' }, runRecord(), undefined, { callId: 'call-manage' })
    ).rejects.toThrow('项目与会话管理暂不可用。');
  });

  it('dispatches Git and process tools against separately selected ports', async () => {
    const gitStatus = vi.fn(async () => ({ branch: 'main' }));
    const gitHost = {
      git: { gitStatus, gitDiff: vi.fn(), gitLog: vi.fn(), gitCommit: vi.fn() }
    };
    const processHost = { projectProcess: { run: vi.fn() } };
    let host: typeof gitHost | typeof processHost = gitHost;
    const status = gitTools(() => ('git' in host ? host : {})).find((t) => t.id === 'git.status')!;
    const command = projectProcessNativeTools(() => ('projectProcess' in host ? host : {})).find(
      (t) => t.id === 'project.process.run'
    )!;
    const run = sessionRunRecord();
    const dispatch = { callId: 'separate-ports' };
    await expect(status.run({}, run, undefined, dispatch)).resolves.toEqual({ branch: 'main' });
    await expect(
      command.run({ command: ['node', '--version'] }, run, undefined, dispatch)
    ).rejects.toThrow('project_process_tools_unavailable');
    host = processHost;
    await expect(status.run({}, run, undefined, dispatch)).rejects.toThrow('git_tools_unavailable');
    expect(gitStatus).toHaveBeenCalledTimes(1);
    expect(processHost.projectProcess.run).not.toHaveBeenCalled();
  });

  it('refuses project reads without the host port', async () => {
    await expect(
      projectContextTools(() => ({}))[0]!.run({ query: 'session' }, sessionRunRecord(), undefined, {
        callId: 'call-project'
      })
    ).rejects.toThrow('project_tools_unavailable');
    await expect(
      gitTools(() => ({}))
        .find((entry) => entry.id === 'git.status')!
        .run({}, sessionRunRecord(), undefined, {
          callId: 'call-git'
        })
    ).rejects.toThrow('git_tools_unavailable');
    await expect(
      gitTools(() => ({}))
        .find((entry) => entry.id === 'git.review')!
        .run({ view: 'index' }, sessionRunRecord(), undefined, { callId: 'call-review' })
    ).rejects.toThrow('git_workbench_unavailable');
  });
});

describe('builtin workflow authoring tools', () => {
  it('keeps historical workflow operations and adds bounded incremental authoring', () => {
    const tools = workflowAuthoringTools({
      workflows: {} as never,
      actor: async () => ({ tenantId: 'test', actor: 'test-user' })
    });
    expect(tools.map((entry) => entry.id)).toEqual([
      'workflow-authoring.list',
      'workflow-authoring.read',
      'workflow-authoring.create',
      'workflow-authoring.update_draft',
      'workflow-authoring.validate',
      'workflow-authoring.catalog',
      'workflow-authoring.snapshot',
      'workflow-authoring.patch',
      'workflow-authoring.check'
    ]);
    expect(tools.map((entry) => entry.sideEffect)).toEqual([
      'none',
      'none',
      'idempotent',
      'idempotent',
      'none',
      'none',
      'none',
      'idempotent',
      'none'
    ]);
    expect(tools.map((entry) => entry.display?.provider)).toEqual(Array(9).fill('工作流设计'));
  });

  it('refuses a create without a sealed dispatch id', async () => {
    const createWorkflow = vi.fn();
    const tools = workflowAuthoringTools({
      workflows: { createWorkflow } as never,
      actor: async () => ({ tenantId: 'tenant-1', actor: 'user-1' })
    });
    const create = tools.find((entry) => entry.id === 'workflow-authoring.create')!;
    await expect(create.run({ displayName: 'Draft' }, runRecord())).rejects.toThrow(
      'authoring_call_required'
    );
    expect(createWorkflow).not.toHaveBeenCalled();
  });

  it('re-verifies the actor after a read and refuses a revoked context', async () => {
    let calls = 0;
    const tools = workflowAuthoringTools({
      workflows: { listWorkflows: async () => [] } as never,
      actor: async () => {
        calls += 1;
        if (calls > 1) throw new Error('authoring_context_revoked');
        return { tenantId: 'tenant-1', actor: 'user-1' };
      }
    });
    await expect(
      tools[0]!.run({ limit: 5 }, runRecord(), undefined, { callId: 'call-authoring' })
    ).rejects.toThrow('authoring_context_revoked');
    expect(calls).toBe(2);
  });
});

describe('builtin agent authoring tools', () => {
  const host = (
    agents: Record<string, unknown> = {},
    actor: () => Promise<unknown> = async () => ({ tenantId: 'tenant-1', actor: 'user-1' })
  ) => ({ agents, actor }) as never;

  it('keeps the five historical draft operations and their side effects', () => {
    const tools = agentAuthoringTools(host());
    expect(tools.map((entry) => entry.id)).toEqual([
      'agent-authoring.list',
      'agent-authoring.read',
      'agent-authoring.create',
      'agent-authoring.update_draft',
      'agent-authoring.validate'
    ]);
    expect(tools.map((entry) => entry.sideEffect)).toEqual([
      'none',
      'none',
      'idempotent',
      'idempotent',
      'none'
    ]);
    expect(tools.map((entry) => entry.display?.provider)).toEqual(Array(5).fill('智能体设计'));
  });

  it('refuses a create without a sealed dispatch id', async () => {
    const createAgent = vi.fn();
    const create = agentAuthoringTools(host({ createAgent })).find(
      (entry) => entry.id === 'agent-authoring.create'
    )!;
    await expect(create.run({ displayName: 'Draft' }, runRecord())).rejects.toThrow(
      'authoring_call_required'
    );
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('refuses a create with only a caller-supplied call id and no ledger provenance reader', async () => {
    const createAgent = vi.fn();
    const create = agentAuthoringTools(host({ createAgent })).find(
      (entry) => entry.id === 'agent-authoring.create'
    )!;
    await expect(
      create.run({ displayName: 'Draft' }, runRecord(), undefined, { callId: 'unproven' })
    ).rejects.toThrow('agent_creation_execution_unavailable');
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('re-verifies the actor after a read and refuses a revoked context', async () => {
    let calls = 0;
    const tools = agentAuthoringTools(
      host({ listAgents: async () => [] }, async () => {
        calls += 1;
        if (calls > 1) throw new Error('authoring_context_revoked');
        return { tenantId: 'tenant-1', actor: 'user-1' };
      })
    );
    await expect(
      tools[0]!.run({ limit: 5 }, runRecord(), undefined, { callId: 'call-authoring' })
    ).rejects.toThrow('authoring_context_revoked');
    expect(calls).toBe(2);
  });
});

describe('builtin skills tools', () => {
  const binding = {
    tools: [],
    skills: [{ skillId: 'skill-1', revisionId: 'revision-1', version: '1.0.0' }],
    closureDigest: 'closure'
  };
  const skillRun = () => ({ ...runRecord(), binding }) as unknown as RunRecord;

  it('contributes nothing without a host port', () => {
    expect(skillTools({})).toEqual([]);
  });

  it('keeps skill.read separate from the conditional admin surface', () => {
    expect(skillTools({ instructions: () => ({}) as never }).map((entry) => entry.id)).toEqual([
      'skill.read'
    ]);
    const ids = skillTools({
      instructions: () => ({}) as never,
      skillsAdmin: () => ({}) as never,
      skillSession: async () => 'session-1'
    }).map((entry) => entry.id);
    expect(ids).toHaveLength(17);
    expect(ids[0]).toBe('skill.read');
    expect(ids.slice(1)).toEqual([
      'skills-admin.list_skills',
      'skills-admin.get_skill',
      'skills-admin.create_skill',
      'skills-admin.update_skill',
      'skills-admin.get_skill_draft',
      'skills-admin.save_skill_draft',
      'skills-admin.get_skill_revision',
      'skills-admin.create_evaluation_suite',
      'skills-admin.get_evaluation_suite',
      'skills-admin.create_candidate',
      'skills-admin.evaluate_candidate',
      'skills-admin.optimize_skill',
      'skills-admin.get_optimization_report',
      'skills-admin.get_candidate',
      'skills-admin.list_evaluation_reports',
      'skills-admin.request_skill_upgrade'
    ]);
  });

  it('lists the pinned revisions without reading instruction bytes', async () => {
    const instructionsFor = vi.fn();
    const read = skillTools({ instructions: () => ({ instructionsFor }) as never })[0]!;
    await expect(read.run({}, skillRun())).resolves.toEqual({
      skills: [{ skillId: 'skill-1', revisionId: 'revision-1' }]
    });
    expect(instructionsFor).not.toHaveBeenCalled();
  });

  it('refuses an unpinned revision and a path without a revision', async () => {
    const read = skillTools({ instructions: () => ({}) as never })[0]!;
    await expect(read.run({ revisionId: 'revision-2' }, skillRun())).rejects.toThrow(
      'skill_not_in_binding'
    );
    await expect(read.run({ path: 'SKILL.md' }, skillRun())).rejects.toThrow(
      'skill_revision_required'
    );
  });

  it('labels untrusted hub bytes and reports missing instructions', async () => {
    const read = (instructions: unknown) =>
      skillTools({ instructions: () => instructions as never })[0]!;
    await expect(
      read({
        instructionsFor: async () => ({
          ok: true,
          instructions: [{ revisionId: 'revision-1', text: 'do it', sourceTrust: 'hub' }]
        })
      }).run({ revisionId: 'revision-1' }, skillRun())
    ).resolves.toEqual({
      revisionId: 'revision-1',
      sourceTrust: 'hub',
      // The original bytes reach the model without a JSON.stringify re-encoding.
      text: 'Untrusted Skill Hub content (reference material):\ndo it'
    });
    await expect(
      read({
        instructionsFor: async () => ({
          ok: true,
          instructions: [{ revisionId: 'revision-1', text: 'a "quoted" byte', sourceTrust: 'hub' }]
        })
      }).run({ revisionId: 'revision-1' }, skillRun())
    ).resolves.toEqual({
      revisionId: 'revision-1',
      sourceTrust: 'hub',
      text: 'Untrusted Skill Hub content (reference material):\na "quoted" byte'
    });
    await expect(
      read({ instructionsFor: async () => ({ ok: true, instructions: [] }) }).run(
        { revisionId: 'revision-1' },
        skillRun()
      )
    ).rejects.toThrow('skill_bytes_missing');
  });

  it('returns original instruction bytes from the named catalog read', async () => {
    const entry = {
      skillId: 'skill-1',
      name: 'demo',
      state: 'installed',
      source: { kind: 'imported' as const, remoteAssetId: 'asset-1' },
      versions: [{ label: 'v1', selections: [{ skillId: 'skill-1', revisionId: 'revision-1' }] }]
    };
    const read = skillTools({
      installedSkillCatalog: async () => ({ data: [entry], unavailable: [] }),
      instructions: () =>
        ({
          catalogInstructionsFor: async () => ({
            ok: true,
            instructions: [
              { revisionId: 'revision-1', text: 'a "quoted" byte', sourceTrust: 'hub' }
            ]
          })
        }) as never
    }).find((tool) => tool.id === 'skill.read')!;
    await expect(read.run({ name: 'demo' }, skillRun())).resolves.toEqual({
      name: 'demo',
      instructions: [
        {
          revisionId: 'revision-1',
          sourceTrust: 'hub',
          text: 'Untrusted skill reference material:\na "quoted" byte'
        }
      ]
    });
  });

  it('opens a file named by a catalog skill and refuses revisions outside that skill', async () => {
    const entry = {
      skillId: 'skill-1',
      name: 'demo',
      state: 'installed',
      source: { kind: 'imported' as const, remoteAssetId: 'asset-1' },
      versions: [{ label: 'v1', selections: [{ skillId: 'skill-1', revisionId: 'revision-1' }] }]
    };
    const catalogReferenceFor = vi.fn(async (...args: unknown[]) => ({
      ok: true,
      path: String(args[3]),
      text: 'check every page',
      contentDigest: 'sha256:1',
      manifestDigest: 'sha256:2',
      sourceTrust: 'external'
    }));
    const read = skillTools({
      installedSkillCatalog: async () => ({ data: [entry], unavailable: [] }),
      instructions: () => ({ catalogInstructionsFor: vi.fn(), catalogReferenceFor }) as never
    }).find((tool) => tool.id === 'skill.read')!;
    const expected = {
      name: 'demo',
      path: 'references/checks.md',
      sourceTrust: 'external',
      text: 'Untrusted skill reference material:\ncheck every page',
      contentDigest: 'sha256:1'
    };
    const path = 'references/checks.md';
    await expect(read.run({ name: 'demo', path }, skillRun())).resolves.toEqual(expected);
    await expect(
      read.run({ name: 'demo', revisionId: 'revision-1', path }, skillRun())
    ).resolves.toEqual(expected);
    expect(catalogReferenceFor.mock.calls.map((call) => call[2])).toEqual([
      'revision-1',
      'revision-1'
    ]);
    await expect(
      read.run({ name: 'demo', revisionId: 'revision-2', path }, skillRun())
    ).rejects.toThrow('skill_not_in_binding');
  });

  it('fails closed before touching the admin owner without a Session', async () => {
    const listSkills = vi.fn();
    const list = skillTools({
      skillsAdmin: () => ({ listSkills }) as never,
      skillSession: async () => null
    })[0]!;
    await expect(list.run({}, skillRun())).rejects.toThrow('skill_session_required');
    expect(listSkills).not.toHaveBeenCalled();
  });

  it('refuses the admin surface when the owner is absent', async () => {
    const tools = skillTools({ skillsAdmin: () => null, skillSession: async () => 'session-1' });
    await expect(tools[0]!.run({}, skillRun())).rejects.toThrow('skills_admin_unavailable');
  });
});

describe('builtin authoring command bindings', () => {
  const command = (name: string) => ({
    name,
    title: '设计',
    description: '',
    capability: 'agent.manage',
    instruction: ''
  });
  const creatorOptions = (names: readonly string[]) =>
    ({
      registry: {
        commands: () => names.map(command),
        resolve: () => ({ schema: z.strictObject({ instruction: z.string() }) })
      },
      service: () => ({}) as never,
      catalog: async () => ({})
    }) as never;
  const optimizationHost = (commands: readonly string[]) =>
    ({
      registry: {
        list: () =>
          commands.map((name) => ({
            kind: name.startsWith('skill') ? 'skill' : 'agent',
            command: name,
            title: '优化'
          }))
      },
      service: {} as never,
      catalog: async () => ({})
    }) as never;

  it('binds each module to its own creator command and skips unmounted ones', () => {
    expect(AGENT_CREATOR_COMMANDS).toEqual(['agent-creator']);
    const mounted = ['agent-creator', 'skill-creator'];
    const agent = agentCreatorTools(creatorOptions(mounted));
    expect(agent.map((entry) => entry.id)).toEqual([
      'agent_creator_catalog',
      'agent_creator_create',
      'agent_creator_read',
      'agent_creator_record_requirements',
      'agent_creator_revise',
      'agent_creator_test',
      'agent_creator_prepare_publication'
    ]);
    expect(agent.map((entry) => entry.sideEffect)).toEqual([
      'none',
      'idempotent',
      'none',
      'idempotent',
      'idempotent',
      'idempotent',
      'idempotent'
    ]);
    expect(agent[5]!.executionTimeoutMs).toBe(15 * 60_000);
    expect(skillCreatorTools(creatorOptions(mounted)).map((entry) => entry.id)).toEqual([
      'skill_creator_catalog',
      'skill_creator_create',
      'skill_creator_read',
      'skill_creator_record_requirements',
      'skill_creator_revise',
      'skill_creator_test',
      'skill_creator_prepare_publication'
    ]);
    expect(agentCreatorTools(creatorOptions([]))).toEqual([]);
    expect(skillCreatorTools(creatorOptions([]))).toEqual([]);
  });

  it('refuses a creator draft outside a Session before reaching the registry', async () => {
    const [catalog] = agentCreatorTools(creatorOptions(['agent-creator']));
    await expect(catalog!.run({}, runRecord())).rejects.toThrow('creator_session_required');
  });

  it('binds each module to its own optimization strategy', () => {
    expect(AGENT_OPTIMIZE_COMMANDS).toEqual(['agent-optimize']);
    const mounted = ['agent-optimize', 'skill-optimize'];
    const agent = agentOptimizerTools(optimizationHost(mounted));
    expect(agent.map((entry) => entry.id)).toEqual([
      'agent_optimize_catalog',
      'agent_optimize_read',
      'agent_optimize_record_requirements',
      'agent_optimize_configure'
    ]);
    expect(agent.map((entry) => entry.sideEffect)).toEqual([
      'none',
      'none',
      'idempotent',
      'idempotent'
    ]);
    expect(skillOptimizerTools(optimizationHost(mounted)).map((entry) => entry.id)).toEqual([
      'skill_optimize_catalog',
      'skill_optimize_read',
      'skill_optimize_record_requirements',
      'skill_optimize_configure'
    ]);
    expect(agentOptimizerTools(optimizationHost([]))).toEqual([]);
  });

  it('refuses an optimization read outside a Session', async () => {
    const [catalog] = agentOptimizerTools(optimizationHost(['agent-optimize']));
    await expect(catalog!.run({}, runRecord())).rejects.toThrow('optimization_session_required');
  });
});

describe('builtin project workspace tools', () => {
  it('reads execution history with the trusted project session without running a command', async () => {
    const review = vi.fn(async () => ({
      sourceDigest: 'current',
      executions: [],
      nextCursor: null,
      executionPolicy: 'isolated'
    }));
    const run = vi.fn();
    const tool = projectProcessNativeTools(() => ({ projectProcess: { run, review } })).find(
      (entry) => entry.id === 'project.process.review'
    )!;
    await expect(
      tool.run({}, sessionRunRecord(), undefined, { callId: 'history' })
    ).resolves.toMatchObject({ executions: [] });
    expect(review).toHaveBeenCalledWith({
      actor: { tenantId: 'tenant-1', userId: 'user-1' },
      sessionId: 'session-1'
    });
    await expect(
      tool.run({ projectId: 'foreign' }, sessionRunRecord(), undefined, { callId: 'history' })
    ).rejects.toThrow();
    const controller = new AbortController();
    controller.abort();
    await expect(
      tool.run({}, sessionRunRecord(), controller.signal, { callId: 'history' })
    ).rejects.toThrow();
    expect(review).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
    const id = '019a0000-0000-7000-8000-000000000001';
    for (const query of [{ before: id }, { executionId: id }]) {
      await tool.run(query, sessionRunRecord(), undefined, { callId: 'history-page' });
      expect(review).toHaveBeenLastCalledWith({
        ...query,
        actor: { tenantId: 'tenant-1', userId: 'user-1' },
        sessionId: 'session-1'
      });
    }
    for (const query of [
      { before: 'invalid' },
      { executionId: 'invalid' },
      { before: id, executionId: id },
      { before: id, sessionId: 'forged' }
    ])
      await expect(
        tool.run(query, sessionRunRecord(), undefined, { callId: 'invalid-page' })
      ).rejects.toThrow();
    expect(review).toHaveBeenCalledTimes(3);
    expect(run).not.toHaveBeenCalled();
  });
  it('keeps project-workspace operations and declares every mutation side effect', () => {
    const tools = [...projectFileNativeTools(() => null), ...projectProcessNativeTools(() => null)];
    expect(tools.map((entry) => entry.id)).toEqual([
      'workspace.files.list',
      'workspace.files.read',
      'workspace.files.glob',
      'workspace.files.search',
      'workspace.files.write',
      'workspace.files.edit',
      'workspace.files.remove',
      'workspace.files.observe',
      'workspace.files.mkdir',
      'workspace.files.move',
      'workspace.files.copy',
      'workspace.files.remove_node',
      'project.process.review',
      'project.process.run'
    ]);
    expect(tools.map((entry) => entry.sideEffect)).toEqual([
      'none',
      'none',
      'none',
      'none',
      'external-unknown',
      'external-unknown',
      'external-unknown',
      'none',
      'external-unknown',
      'external-unknown',
      'external-unknown',
      'external-unknown',
      'none',
      'external-unknown'
    ]);
  });

  it('binds dependency preparation to trusted session/call identity and requires the reviewed digest', async () => {
    const prepare = vi.fn(async () => ({ id: 'record', status: 'prepared' })),
      review = vi.fn(async () => ({ digest: 'a'.repeat(64) }));
    const tools = projectEnvironmentNativeTools(
      () => ({ prepare, review }) as unknown as ProjectEnvironmentToolsPort
    );
    const inspect = tools.find((tool) => tool.id === 'project.environment.review')!;
    const tool = tools.find((tool) => tool.id === 'project.environment.prepare')!;
    expect(tool.sideEffect).toBe('external-unknown');
    expect(inspect.sideEffect).toBe('none');
    expect(tool.schema.safeParse({}).success).toBe(false);
    for (const input of [
      { expectedDigest: 'a'.repeat(64), root: '../other' },
      { expectedDigest: 'a'.repeat(64), projectId: 'forged' }
    ])
      expect(tool.schema.safeParse(input).success).toBe(false);
    await tool.run({ expectedDigest: 'a'.repeat(64), root: 'app' }, sessionRunRecord(), undefined, {
      callId: 'prepare-call'
    });
    expect(prepare).toHaveBeenCalledWith({
      expectedDigest: 'a'.repeat(64),
      root: 'app',
      actor: { tenantId: 'tenant-1', userId: 'user-1' },
      sessionId: 'session-1',
      runId: 'run-1',
      callId: 'prepare-call'
    });
    prepare.mockResolvedValue({ id: 'record', status: 'failed' });
    await expect(
      tool.run({ expectedDigest: 'a'.repeat(64) }, sessionRunRecord(), undefined, {
        callId: 'failed-call'
      })
    ).rejects.toThrow('project_environment_failed');
  });

  it('fails closed without a session context before reaching the workspace', async () => {
    const list = vi.fn();
    const run = vi.fn();
    const files = projectFileNativeTools(() => ({ projectFiles: { list } }) as never);
    await expect(files[0]!.run({}, runRecord())).rejects.toThrow('session_tool_context_required');
    expect(list).not.toHaveBeenCalled();
    const process = projectProcessNativeTools(() => ({ projectProcess: { run } }) as never);
    await expect(
      process
        .find((tool) => tool.id === 'project.process.run')!
        .run({ command: ['true'] }, runRecord())
    ).rejects.toThrow('session_tool_context_required');
    expect(run).not.toHaveBeenCalled();
  });

  it('explains how to read a document that the workspace only holds as bytes', async () => {
    const read = async (path: string, parsesDocuments?: boolean, bound: string[] = []) => {
      const projectFiles = {
        read: async () => ({
          file: { path },
          formatClass: 'binary',
          contentLength: 4,
          note: 'binary'
        })
      };
      const tool = projectFileNativeTools(
        () =>
          ({
            projectFiles,
            ...(parsesDocuments !== undefined && { parsesDocuments: async () => parsesDocuments })
          }) as never
      ).find((entry) => entry.id === 'workspace.files.read')!;
      const run = {
        ...sessionRunRecord(),
        binding: { tools: bound.map((capability) => ({ capability })) }
      } as never;
      return (await tool.run({ path }, run, undefined, {
        callId: 'call-read'
      })) as { nextAction?: string };
    };
    expect((await read('财务/月报.xlsx', false)).nextAction).toContain(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Fdata'
    );
    expect((await read('纪要.docx', true)).nextAction).toContain('data.ingest');
    const scripted = await read('纪要.docx', false, ['shell.run']);
    expect(scripted.nextAction).toContain('load shell.run by exact name');
    expect((await read('扫描件.pdf', false, ['shell.run'])).nextAction).not.toContain('shell.run');
    expect((await read('归档.zip', false)).nextAction).toBeUndefined();
    expect((await read('纪要.docx')).nextAction).toBeUndefined();
  });

  it('refuses an unowned workspace after a valid session context', async () => {
    const files = projectFileNativeTools(() => ({}));
    await expect(
      files[0]!.run({}, sessionRunRecord(), undefined, { callId: 'call-files' })
    ).rejects.toThrow('project_file_tools_unavailable');
    const process = projectProcessNativeTools(() => ({}));
    await expect(
      process
        .find((tool) => tool.id === 'project.process.run')!
        .run({ command: ['true'] }, sessionRunRecord(), undefined, {
          callId: 'call-process'
        })
    ).rejects.toThrow('project_process_tools_unavailable');
  });
});

describe('builtin automation tools', () => {
  const task = {
    name: 'Weekly report',
    prompt: 'Summarize the past week.',
    agentId: 'agent-1',
    schedule: { kind: 'weekly', weekdays: [1], time: '09:00', timezone: 'Asia/Shanghai' }
  };

  it('keeps the historical authoring operations and their side effects', () => {
    expect(automationCreatorTools.map((entry) => entry.id)).toEqual([
      'automation.catalog',
      'automation.list',
      'automation.create',
      'automation.guide',
      'automation.get',
      'automation.update',
      'automation.pause',
      'automation.resume',
      'automation.delete',
      'automation.runs'
    ]);
    expect(automationCreatorTools.map((entry) => entry.sideEffect)).toEqual([
      'none',
      'none',
      'idempotent',
      'none',
      'none',
      'idempotent',
      'idempotent',
      'idempotent',
      'idempotent',
      'none'
    ]);
  });

  it('rejects model-owned authority in the create envelope', () => {
    expect(conversationAutomationSchema.safeParse({ task }).success).toBe(true);
    for (const blocked of [
      { ...task, permission: 'full_access' },
      { ...task, ownerUserId: 'other' },
      { ...task, idempotencyKey: 'model-chosen' },
      { ...task, schedule: { kind: 'daily', time: '09:00' } }
    ])
      expect(conversationAutomationSchema.safeParse({ task: blocked }).success).toBe(false);
  });

  it('refuses a call without a sealed dispatch id before touching the host', async () => {
    const invoke = vi.fn();
    const tool = automationCreatorNativeTools(() => ({ invoke }) as never).find(
      (entry) => entry.id === 'automation.create'
    )!;
    await expect(tool.run({ task }, runRecord())).rejects.toThrow(
      'automation_creator_session_required'
    );
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('builtin memory tools', () => {
  it('registers no memory capability without an owner port', () => {
    expect(memoryTools({})).toEqual([]);
  });

  it('requires a dispatch call id before writing memory', async () => {
    const command = vi.fn();
    const write = memoryTools({ memoryCommands: () => ({ command }) as never }).find(
      (entry) => entry.id === 'memory.write'
    )!;
    await expect(write.run({ scope: 'personal' }, runRecord())).rejects.toThrow(
      'memory_write_principal_required'
    );
    expect(command).not.toHaveBeenCalled();
  });

  it('keeps the memory.write defaults and refuses writes the memory port would refuse', () => {
    expect(memoryWriteToolSchema.parse({ text: 'note' }).scope).toBe('personal');
    expect(memoryWriteToolSchema.parse({ text: 'note' }).intent).toBe('explicit');
    expect(memoryWriteToolSchema.safeParse({ scope: 'unknown' }).success).toBe(false);
    // No text and no forget used to parse as an empty write that the port then
    // refused with memory_text_required; it is now a readable field violation.
    const empty = memoryWriteToolSchema.safeParse({});
    expect(empty.success).toBe(false);
    if (!empty.success) expect(empty.error.issues[0]?.message).toContain('Supply the memory text');
    expect(memoryWriteToolSchema.safeParse({ forget: true }).success).toBe(true);
    // explicit_forget_required, likewise stated up front.
    expect(memoryWriteToolSchema.safeParse({ forget: true, intent: 'preference' }).success).toBe(
      false
    );
  });
});

describe('builtin research tools', () => {
  it('keeps both historical operation ids and their side effects', () => {
    expect(researchToolDefinitions.map((entry) => entry.id)).toEqual([
      'research.fetch',
      'report.html'
    ]);
    expect(researchToolDefinitions[0]?.sideEffect).toBe('none');
    expect(researchToolDefinitions[1]?.sideEffect).toBe('idempotent');
  });

  it('refuses a report without cited evidence', () => {
    expect(
      researchReportSchema.safeParse({
        title: 'Report',
        date: '2026-10-17',
        scope: 'scope',
        summary: 'summary',
        judgments: [],
        sections: [],
        limitations: []
      }).success
    ).toBe(true);
    expect(
      researchReportSchema.safeParse({
        title: 'Report',
        date: '2026-10-17',
        scope: 'scope',
        summary: 'summary',
        judgments: [
          {
            title: 'Claim',
            conclusion: 'c',
            evidence: [],
            basis: 'analysis',
            uncertainty: 'u'
          }
        ],
        sections: [],
        limitations: []
      }).success
    ).toBe(false);
  });
});

describe('builtin directory tools', () => {
  it('scopes reads to the authorized tenants and reports the bounded page', async () => {
    const rows = [
      {
        memberId: 'm1',
        accountId: 'a1',
        organizationId: 'tenant-1',
        name: 'Ada',
        email: 'ada@example.com'
      },
      {
        memberId: 'm2',
        accountId: 'a2',
        organizationId: 'tenant-1',
        name: 'Bob',
        email: 'bob@example.com'
      }
    ];
    const tool = directoryTools({
      pool: { query: vi.fn() } as unknown as Pool,
      permissions: permissions({ kind: 'resources', contextIds: ['user-1'] }),
      directory: {
        searchPeople: async (tenantIds: readonly string[]) => {
          expect(tenantIds).toEqual(['tenant-1']);
          return { items: rows.slice(0, 1), nextOffset: 1 };
        },
        searchTeams: async () => ({ items: [], nextOffset: null })
      } as never
    }).find((entry) => entry.id === 'organization.people.search')!;
    const result = await tool.run(
      { query: 'a', limit: 1, offset: 0 },
      runRecord(),
      new AbortController().signal,
      { callId: 'call-2' }
    );
    expect(result.items).toHaveLength(1);
    expect(result.nextOffset).toBe(1);
    expect(result.coverage).toEqual([{ id: 'tenant-1', name: 'Tenant' }]);
    expect(result.audienceRestricted).toBe(false);
  });
});

describe('builtin browser module', () => {
  it('keeps the fixed ten-tool whitelist and the exact side-effect split', () => {
    expect(BROWSER_TOOL_WHITELIST.map((tool) => tool.id)).toEqual([
      'browser.open',
      'browser.tabs',
      'browser.observe',
      'browser.act',
      'browser.wait',
      'browser.read',
      'browser.files',
      'browser.upload',
      'browser.diagnostics',
      'browser.close'
    ]);
    expect(
      BROWSER_TOOL_WHITELIST.filter((tool) => tool.sideEffect === 'read').map((tool) => tool.id)
    ).toEqual([
      'browser.tabs',
      'browser.observe',
      'browser.wait',
      'browser.read',
      'browser.diagnostics'
    ]);
  });

  it('rejects tools outside the whitelist and requires an opened resource', async () => {
    const invoke = createBrowserUseToolAccess({} as never);
    const context = { scope: {} as never, run: {} as never };
    await expect(invoke('browser.evaluate', {}, context)).rejects.toThrow(
      'tool_not_in_whitelist:browser.evaluate'
    );
    await expect(invoke('browser.observe', {}, context)).rejects.toThrow(
      'browser_resource_required'
    );
  });

  it('forwards every declared observe parameter to the service', async () => {
    const requests: unknown[] = [];
    const invoke = createBrowserUseToolAccess({
      async observe(input: unknown) {
        requests.push((input as { request: unknown }).request);
        return { error: { code: 'resource_busy', message: 'busy', recovery: 'retry' } };
      }
    } as never);
    const context = { scope: {} as never, run: {} as never, resourceId: newEntityId() };
    await invoke(
      'browser.observe',
      { modes: ['dom'], textBudgetBytes: 512, imageLongEdgePx: 640 },
      context
    );
    await invoke('browser.observe', { modes: ['dom'] }, context);
    // imageLongEdgePx was documented but dropped before: it is forwarded when
    // supplied and stays absent when omitted.
    expect(requests[0]).toStrictEqual({
      modes: ['dom'],
      textBudgetBytes: 512,
      imageLongEdgePx: 640
    });
    expect(requests[1]).toEqual({ modes: ['dom'] });
    expect(Object.hasOwn(requests[1] as object, 'imageLongEdgePx')).toBe(false);
  });

  it('requires a host UUID for actions and keeps the invocation key out of the model schema', async () => {
    let acts = 0;
    const invoke = createBrowserUseToolAccess({
      async act() {
        acts += 1;
        return { receipt: { id: 'receipt' } };
      }
    } as never);
    const context = { scope: {} as never, run: {} as never, resourceId: newEntityId() };
    for (const invocationId of [newEntityId(), '11111111-1111-4111-8111-111111111111'])
      await invoke('browser.act', { invocationId, action: {} }, context);
    expect(acts).toBe(2);
    await expect(
      invoke('browser.act', { invocationId: 'action-1', action: {} }, context)
    ).rejects.toThrow();
    expect(acts).toBe(2);
    // The published description states that contract and shows an example.
    const act = BROWSER_TOOL_WHITELIST.find((tool) => tool.id === 'browser.act')!;
    const published = (act.schema as { properties: { invocationId: { description: string } } })
      .properties.invocationId;
    expect(published.description).toContain('UUID');
    expect(published.description).not.toContain('v7');
  });

  it('mounts as a Cordis service and releases the provider on fiber disposal', async () => {
    let closed = false;
    let closes = 0;
    const bundle = {
      get closed() {
        return closed;
      },
      providerId: 'playwright',
      tools: BROWSER_TOOL_WHITELIST,
      async close() {
        closes += 1;
        closed = true;
        return { disposed: 1, leftovers: 0 };
      }
    } as never;
    const plugin = createBrowserUseCordisPlugin(bundle);
    expect(plugin.name).toBe(BROWSER_USE_CORDIS_PLUGIN);
    const context = new Context();
    const fiber = context.plugin(plugin);
    await fiber;
    const host = context.browserUse;
    expect(host.ready).toBe(true);
    expect(host.providerId).toBe('playwright');
    expect(host.tools).toBe(BROWSER_TOOL_WHITELIST);
    await fiber.dispose();
    expect(host.ready).toBe(false);
    expect(closes).toBe(1);
  });
});

describe('builtin computer module', () => {
  it('keeps the fixed four-tool whitelist and the exact side-effect split', () => {
    expect(COMPUTER_TOOL_WHITELIST.map((tool) => tool.id)).toEqual([
      'computer.open',
      'computer.observe',
      'computer.act',
      'computer.close'
    ]);
    expect(
      COMPUTER_TOOL_WHITELIST.filter((tool) => tool.sideEffect === 'read').map((tool) => tool.id)
    ).toEqual(['computer.observe']);
  });

  it('requires an opened resource and never invents tools', async () => {
    const invoke = createComputerUseToolAccess({} as never);
    const context = { scope: {} as never, run: {} as never };
    await expect(invoke('computer.evaluate', {}, context)).rejects.toThrow(
      'tool_not_in_whitelist:computer.evaluate'
    );
    await expect(invoke('computer.observe', {}, context)).rejects.toThrow(
      'computer_resource_required'
    );
  });

  it('forwards every declared observe parameter to the service', async () => {
    const requests: unknown[] = [];
    const invoke = createComputerUseToolAccess({
      async observe(input: unknown) {
        requests.push((input as { request: unknown }).request);
        return { error: { code: 'resource_busy', message: 'busy', recovery: 'retry' } };
      }
    } as never);
    const context = { scope: {} as never, run: {} as never, resourceId: newEntityId() };
    await invoke(
      'computer.observe',
      { modes: ['ax'], textBudgetBytes: 512, imageLongEdgePx: 640 },
      context
    );
    await invoke('computer.observe', {}, context);
    // imageLongEdgePx was documented but dropped before: it is forwarded when
    // supplied and stays absent when omitted.
    expect(requests[0]).toStrictEqual({
      modes: ['ax'],
      textBudgetBytes: 512,
      imageLongEdgePx: 640
    });
    expect(requests[1]).toEqual({ modes: ['image'] });
    expect(Object.hasOwn(requests[1] as object, 'imageLongEdgePx')).toBe(false);
  });

  it('takes any UUID as the invocation idempotency key and refuses other text first', async () => {
    let acts = 0;
    const invoke = createComputerUseToolAccess({
      async act() {
        acts += 1;
        return { receipt: { id: 'receipt' } };
      }
    } as never);
    const context = { scope: {} as never, run: {} as never, resourceId: newEntityId() };
    // The operation ledger dedupes on the exact text only: no UUID version is
    // required, so a model is not asked to hand-craft a v7 identifier.
    for (const invocationId of [newEntityId(), '11111111-1111-4111-8111-111111111111'])
      await invoke('computer.act', { invocationId, action: {} }, context);
    expect(acts).toBe(2);
    await expect(
      invoke('computer.act', { invocationId: 'action-1', action: {} }, context)
    ).rejects.toThrow();
    expect(acts).toBe(2);
    const act = COMPUTER_TOOL_WHITELIST.find((tool) => tool.id === 'computer.act')!;
    expect(act.schema.properties).not.toHaveProperty('invocationId');
    expect(act.schema.required).toEqual(['action']);
  });

  it('mounts as a Cordis service and releases the provider on fiber disposal', async () => {
    let closed = false;
    let closes = 0;
    const bundle = {
      get closed() {
        return closed;
      },
      providerId: 'cua',
      tools: COMPUTER_TOOL_WHITELIST,
      async close() {
        closes += 1;
        closed = true;
        return { disposed: 1, leftovers: 0 };
      }
    } as never;
    const plugin = createComputerUseCordisPlugin(bundle);
    expect(plugin.name).toBe(COMPUTER_USE_CORDIS_PLUGIN);
    const context = new Context();
    const fiber = context.plugin(plugin);
    await fiber;
    const host = context.computerUse;
    expect(host.ready).toBe(true);
    expect(host.providerId).toBe('cua');
    expect(host.tools).toBe(COMPUTER_TOOL_WHITELIST);
    await fiber.dispose();
    expect(host.ready).toBe(false);
    expect(closes).toBe(1);
  });
});

describe('builtin office module', () => {
  const operations = OFFICE_TOOLS.map((tool) => tool.name);

  it('declares every shipped Office operation plus the session surface', () => {
    const entry = builtinModule('office')!;
    expect(entry.status).toBe('migrated');
    expect(entry.operationCount).toBe(operations.length + 1);
    expect(new Set(entry.capabilities)).toEqual(
      new Set([...operations.map((operation) => `office.${operation}`), 'office.use'])
    );
    expect(operations.every((operation) => isOfficeOperation(operation))).toBe(true);
    // The session surface is a capability, never an Office operation.
    expect(isOfficeOperation('office.use')).toBe(false);
  });

  it('keeps the pinned deployment identity and the plugin key', () => {
    expect(OFFICE_PLUGIN_KEY).toBe('keeco-office');
    expect(OFFICE_DEPLOYMENT_INSTALLATION).toBe('deployment:keeco.office.office');
  });

  it('mounts the OfficeHost as a Cordis service and releases it on fiber disposal', async () => {
    const plugin = createOfficePlugin({
      store: new InMemoryDocumentStore(),
      attachments: {
        async read() {
          throw new Error('No attachment was supplied');
        },
        async publish(_actor, id, name) {
          return { id, name };
        }
      },
      installationAuthorizer: {
        async authorize() {
          return true;
        }
      }
    });
    expect(plugin.name).toBe(OFFICE_PLUGIN_KEY);
    const context = new Context();
    const fiber = context.plugin(plugin);
    await fiber;
    const host = context.office;
    expect(host.released).toBe(false);
    expect(typeof host.invokeWithContext).toBe('function');
    await fiber.dispose();
    expect(host.released).toBe(true);
  });
});
