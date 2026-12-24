import { builtinCapabilityOwner } from '@keeco/plugins/catalog';
import { localPathSearchAccess } from '@keeco/plugins/system-shared/local-path-search';
import { desktopFileTools } from '@keeco/plugins/system-shared/desktop-files';
import {
  isDesktopFileTool,
  localFileDefinition,
  projectFileDeclaration,
  workspaceFileDeclaration
} from '@keeco/plugins/workspace-files';
import {
  applicationPolicyCapability,
  isBoundResourceRead,
  supportsPeerProjectFileCall
} from '../packages/execution-plane/src/application-permission-port.js';
import { taskModeAllowsTool } from '../packages/execution-plane/src/harness/task-mode.js';
import { isWebApplicationTool } from '../packages/execution-plane/src/web-application-call.js';
import { localizedText, parseConnectorCapability } from '@keeco/contracts';
import { expect, it, vi } from 'vitest';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { NativeAgentTools, defineNativeToolDefinitions } from '@keeco/execution-plane';
import type { NativeToolInvoker } from '../packages/execution-plane/src/harness/native-tool-bridge.js';
import { Session, SessionId } from '@keeco/harness/runtime/session';
import type { ToolDefinition } from '@keeco/harness/runtime/tools';
import { preparedGeneration } from './fixtures/dsh-run-path/helpers.js';
import { agentRuntimeTools, extendEvidencePageSchema } from '@keeco/plugins/sessions';
import {
  CapabilityPermissions,
  builtinCapabilityProvider,
  createRunToolApprovalPolicy,
  createSessionApprovalPolicy,
  permissionDigest,
  type CapabilityPermissionStorage
} from '@keeco/execution-plane';
import type { SystemCapability } from '../packages/execution-plane/src/system-capability-catalog.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { permissionControl } from './helpers/permission-policy.js';
import { AGENT_IDS, RELEASE_DIGESTS } from './execution-binding/fixtures.js';

async function fixture(
  readCapability = 'workspace.files.read',
  otherReadCapability = 'files.read',
  sourceToolDeferral?: () => Promise<string | undefined>,
  sessionFileScope: () => Promise<'workspace' | 'desktop' | null> = async () => 'workspace',
  canSearchLocalPaths?: ReturnType<typeof localPathSearchAccess>
) {
  const { run } = await evidenceFixture();
  run.status = 'running';
  run.barrier = { active: false } as typeof run.barrier;
  const definitions: SystemCapability[] = [readCapability, otherReadCapability].map((id) => ({
    id,
    capability: id,
    title: id,
    description: 'read files',
    domain: '文件',
    registered: true,
    sideEffect: 'none',
    schema: { type: 'object' }
  }));
  run.binding = {
    ...run.binding!,
    tools: definitions.map(({ id }) => ({
      capability: id,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    }))
  };
  const enabled = new Set([readCapability]);
  const blocked = new Set<string>();
  const storage: CapabilityPermissionStorage = {
    identity: vi.fn(async () => ({
      accountId: 'account',
      contexts: [
        {
          id: 'owner',
          tenantId: 'tenant',
          name: 'test',
          kind: 'organization' as const,
          state: 'active' as const,
          requiresEnterpriseAuthentication: false
        }
      ]
    })),
    settings: vi.fn(async (_account: string, ids: string[]) =>
      ids.map((id) => ({
        capability: id,
        enabled: enabled.has(id),
        mode: enabled.has(id) ? ('allow' as const) : ('deny' as const),
        revision: 1,
        authorization_scope: {
          contextIds: ['owner'],
          definitionDigest: permissionDigest({ type: 'object' })
        }
      }))
    ),
    resourceAccess: vi.fn(async (ids: string[]) =>
      ids.filter((id) => !blocked.has(id)).map((capability) => ({ capability, tenantId: 'tenant' }))
    ),
    updateSettings: vi.fn(),
    executors: vi.fn(),
    list: vi.fn(),
    getRun: vi.fn()
  };
  const permissions = new CapabilityPermissions(storage, () => definitions);
  const localSourceRoot = vi.fn(async (): Promise<string | null> => null);
  const canUseDesktopFileTool = vi.fn((_id: string) => true);
  const native = new NativeAgentTools({
    store: new InMemoryRunStore(),
    permissions,
    sessionFileScope,
    localSourceRoot,
    canUseDesktopFileTool,
    canSearchLocalPaths,
    ...(sourceToolDeferral ? { sourceToolDeferral } : {})
  });
  const tool = agentRuntimeTools({
    store: {} as never,
    catalog: native,
    moduleForCapability: builtinCapabilityOwner
  }).find((tool) => tool.id === 'tools.load')!;
  const discover = (input: object) =>
    tool.run(tool.schema.parse(input), run, undefined, {
      callId: 'discovery',
      toolCatalog: definitions.map(({ id, description, schema }) => ({
        id,
        description: localizedText(description),
        inputSchema: schema
      }))
    });
  return {
    run,
    definitions,
    enabled,
    storage,
    permissions,
    native,
    discover,
    localSourceRoot,
    canUseDesktopFileTool,
    tool,
    block: (...capabilities: string[]) => {
      for (const id of capabilities.length ? capabilities : definitions.map((item) => item.id))
        blocked.add(id);
    }
  };
}

it('reads only the selected live domain once per search and rechecks authority on every call', async () => {
  const { run } = await evidenceFixture();
  const rows = (['agent', 'skill'] as const).map((kind) => ({
    kind,
    id: kind,
    digest: 'digest-' + kind,
    name: kind,
    description: ''
  }));
  run.status = 'running';
  run.barrier = { active: false } as typeof run.barrier;
  run.binding = {
    ...run.binding!,
    catalogCandidates: rows,
    workspaceSkillDiscovery: true,
    skills: [],
    tools: ['catalog.consult', 'skill.read'].map((capability) => ({
      capability,
      capabilityVersion: '1',
      operations: [],
      plugin: null
    }))
  };
  const store = new InMemoryRunStore();
  const revalidate = vi.spyOn(store, 'revalidateSessionRun').mockResolvedValue({ ok: true });
  const workspace = vi.fn(async () => []);
  const runtimeCatalog = vi.fn(async () => rows);
  const discoverable = vi.fn(async (_run: unknown, ids: readonly string[]) => new Set(ids));
  const native = new NativeAgentTools({
    store,
    runtimeCatalog,
    workspaceSkills: () => workspace,
    permissions: { discoverable } as unknown as CapabilityPermissions,
    searchAssets: async () => ({ items: [], hasMore: false, unavailableSources: [] })
  });
  const tools = agentRuntimeTools({ store, catalog: native });
  const search = (name: string) => tools.find((tool) => tool.id === name)!.run({}, run);
  try {
    expect(await search('agent.search')).toMatchObject({
      items: [{ kind: 'agent', use: { tool: 'catalog.consult' } }]
    });
    expect(runtimeCatalog).toHaveBeenCalledExactlyOnceWith(
      run.binding.principal,
      run.binding.model,
      'agent'
    );
    expect(workspace).not.toHaveBeenCalled();
    expect(await search('skill.search')).toMatchObject({
      items: [{ kind: 'skill', use: { tool: 'skill.read' } }]
    });
    expect(runtimeCatalog).toHaveBeenCalledTimes(2);
    expect(runtimeCatalog).toHaveBeenLastCalledWith(
      run.binding.principal,
      run.binding.model,
      'skill'
    );
    expect(workspace).toHaveBeenCalledTimes(1);
    expect(discoverable).toHaveBeenCalledTimes(2);
    runtimeCatalog.mockResolvedValueOnce(rows.map((row) => ({ ...row, digest: 'changed' })));
    expect(await search('agent.search')).toMatchObject({ items: [] });
    revalidate.mockResolvedValueOnce({
      ok: false,
      reason: 'session_authorization_revoked',
      message: 'revoked'
    });
    await expect(search('agent.search')).rejects.toThrow('session_authorization_revoked');
    expect(runtimeCatalog).toHaveBeenCalledTimes(3);

    const agent = {
      ...AGENT_IDS,
      installationVersion: 1,
      revisionDigest: RELEASE_DIGESTS.revision,
      candidateDigest: RELEASE_DIGESTS.candidate,
      behaviorDigest: RELEASE_DIGESTS.behavior,
      compilerVersion: '1'
    };
    run.binding = { ...run.binding, agent: { ...agent, capabilityPolicy: 'session' } };
    expect(await search('skill.search')).toMatchObject({
      items: [{ kind: 'skill', use: { tool: 'skill.read' } }]
    });
    const [found] = (await search('agent.search')).items as { use?: unknown }[];
    expect(found?.use).toBeUndefined();
    run.binding = { ...run.binding, agent };
    expect(await native.liveSessionAssets(run)).toEqual([]);
    expect(await search('skill.search')).toMatchObject({ items: [] });
  } finally {
    await native.close();
  }
});

it('requires the exact sealed evidence schema and a live grant at approval', async () => {
  const f = await fixture('agent.result');
  try {
    const revalidate = vi.fn(async () => ({ ok: true as const }));
    const approve = createRunToolApprovalPolicy(
      { getRun: async () => f.run, revalidateSessionRun: revalidate },
      { waiver: async () => null },
      f.permissions
    );
    const decide = (toolSchema: unknown) =>
      approve({
        runId: f.run.id,
        tenantId: f.run.tenantId,
        capabilityId: 'agent.result',
        toolName: 'agent.result',
        arguments: { part: 'index' },
        toolSchema,
        sideEffect: 'none',
        signal: new AbortController().signal
      });
    const base = f.definitions[0]!.schema;
    const extended = extendEvidencePageSchema('agent.result', base);
    const drift = { kind: 'deny', reason: 'capability_registration_changed' };
    expect(await decide(extended)).toMatchObject(drift);
    expect(await decide(base)).toMatchObject({ kind: 'allow' });
    f.run.binding = { ...f.run.binding!, sessionContinuityVersion: 1 };
    expect(await decide(base)).toMatchObject(drift);
    expect(await decide({ ...extended, additionalProperties: true })).toMatchObject(drift);
    expect(await decide(extended)).toMatchObject({ kind: 'allow' });
    revalidate.mockResolvedValueOnce({
      ok: false,
      reason: 'session_authorization_revoked'
    } as never);
    expect(await decide(extended)).toMatchObject({
      kind: 'deny',
      reason: 'session_authorization_revoked'
    });
  } finally {
    await f.native.close();
  }
});

it('ignores old allow and deny settings in project tool discovery and honors live resource policy', async () => {
  const f = await fixture();
  try {
    expect(await f.discover({ query: 'read files', limit: 1 })).toMatchObject({
      loadedTools: ['workspace.files.read'],
      hasMore: true
    });
    expect(f.storage.identity).toHaveBeenCalledTimes(1);
    expect(await f.discover({ names: ['files.read'] })).toMatchObject({
      loadedTools: ['files.read']
    });
    expect(f.storage.settings).not.toHaveBeenCalled();
    f.block('files.read');
    await expect(f.discover({ names: ['files.read'] })).rejects.toThrow(
      'Only tools currently available'
    );
    expect(await f.discover({})).toEqual({
      tools: [{ id: 'workspace.files.read', version: '1.0.0' }]
    });
    f.block('workspace.files.read');
    expect(await f.discover({ query: 'read files' })).toMatchObject({ loadedTools: [] });
    expect(
      await f.permissions.offer(f.run, 'workspace.files.read', { path: 'README.md' })
    ).toBeNull();
  } finally {
    await f.native.close();
  }
});

it('offers workspace operations only while the session has an authorized directory', async () => {
  let scope: 'desktop' | 'workspace' | null = 'desktop';
  const f = await fixture('workspace.files.read', 'files.read', undefined, async () => scope);
  try {
    const workspace = { names: ['workspace.files.read'] };
    await expect(f.discover(workspace)).rejects.toThrow('Only tools currently available');
    expect(await f.discover({ names: ['files.read'] })).toMatchObject({
      loadedTools: ['files.read']
    });
    scope = 'workspace';
    expect(await f.discover(workspace)).toMatchObject({ loadedTools: ['workspace.files.read'] });
    scope = null;
    expect(await f.discover({ query: 'read files' })).toMatchObject({
      loadedTools: ['files.read']
    });
  } finally {
    await f.native.close();
  }
});

function desktopOwner(f: Awaited<ReturnType<typeof fixture>>, ownerId: string) {
  const principal = {
    ...f.run.input.principal!,
    source: 'trusted-local' as const,
    localOwnerAuthentication: {
      kind: 'local-owner' as const,
      ownerId,
      deviceId: 'device',
      proof: {
        kind: 'loopback' as const,
        channel: 'trusted-host' as const,
        verifiedAt: new Date().toISOString()
      }
    }
  };
  f.run.input.principal = principal;
  f.run.binding = { ...f.run.binding!, principal };
  return principal;
}

it('limits desktop file tools to a versioned workspace path and a trusted native dispatch', async () => {
  const invoke = vi.fn(async () => ({ status: 'opened' }));
  const tools = desktopFileTools(invoke);
  expect(tools.map((tool) => tool.id)).toEqual([
    'os.files.inspect',
    'os.files.open',
    'os.files.reveal',
    'os.share.file'
  ]);
  expect(isDesktopFileTool('os.files.delete')).toBe(false);
  const args = { path: '资料/报告.pdf', expectedVersion: 2 };
  const f = await fixture('os.files.inspect', 'os.share.file');
  try {
    f.run.executionKind = 'harness';
    const principal = desktopOwner(f, 'local-owner');
    const dispatch = {
      callId: 'item',
      native: {
        kind: 'native-tool' as const,
        runId: f.run.id,
        callId: 'tool:item',
        attemptId: 'attempt',
        generation: 1,
        writerFence: 'writer',
        bindingDigest: 'digest',
        runtimeSessionId: 'runtime'
      }
    };
    for (const tool of tools) {
      const { id, schema } = tool;
      const inspect = id === 'os.files.inspect';
      expect(isDesktopFileTool(id)).toBe(true);
      expect(tool.sideEffect).toBe(inspect ? 'none' : 'external-unknown');
      expect(taskModeAllowsTool('plan', { sideEffect: tool.sideEffect })).toBe(inspect);
      expect(builtinCapabilityOwner(id)).toBe('desktop-files');
      expect(builtinCapabilityProvider({ name: id })?.id).toBe('@keeco/desktop-files');
      expect(isWebApplicationTool(id)).toBe(false);
      expect(supportsPeerProjectFileCall(id)).toBe(false);
      expect(applicationPolicyCapability(id)).toBe('sessions.files.read');
      expect(workspaceFileDeclaration(id)?.resourcePermission).toBe('projects.files.read');
      expect(isBoundResourceRead(id)).toBe(inspect);
      expect(schema.safeParse({ path: args.path }).success).toBe(true);
      for (const invalid of [
        { path: '../private' },
        { path: '/etc/passwd' },
        { path: 'C:/other' },
        { expectedVersion: 0 },
        { expectedVersion: 1.5 },
        { sessionId: 'other' },
        { projectId: 'other' },
        { recipient: 'somebody' }
      ])
        expect(schema.safeParse({ ...args, ...invalid }).success).toBe(false);
      await expect(tool.run(args, f.run)).rejects.toThrow('desktop_file_session_required');
      await tool.run(args, f.run, undefined, dispatch);
      expect(invoke).toHaveBeenLastCalledWith(id, args, f.run, undefined, dispatch);
    }
    invoke.mockClear();
    const share = () => tools.at(-1)!.run(args, f.run, undefined, dispatch);
    f.run.input.principal = { ...principal, source: 'http-session' };
    await expect(share()).rejects.toThrow('desktop_file_session_required');
    f.run.input.principal = {
      ...principal,
      peerAccess: {
        pairingId: 'pair',
        grantId: 'grant',
        revision: 1,
        deviceId: 'phone',
        sessionId: 'session'
      }
    };
    await expect(share()).rejects.toThrow('desktop_file_session_required');
    f.run.input.principal = {
      ...principal,
      delegatedBy: { source: 'trusted-local', subject: principal.subject }
    };
    await expect(share()).rejects.toThrow('desktop_file_session_required');
    f.run.input.principal = principal;
    f.run.parentRunId = 'parent';
    await expect(share()).rejects.toThrow('desktop_file_session_required');
    expect(invoke).not.toHaveBeenCalled();
  } finally {
    await f.native.close();
  }
});

it('loads desktop file tools only for a live local folder and an enabled OS provider', async () => {
  const files = 'os.files.inspect',
    share = 'os.share.file';
  const f = await fixture(files, share);
  try {
    f.run.executionKind = 'harness';
    f.enabled.add(share);
    const request = { names: [files, share] };
    await expect(f.discover(request)).rejects.toThrow('Only tools currently available');
    desktopOwner(f, 'local-owner');
    await expect(f.discover(request)).rejects.toThrow('Only tools currently available');
    expect(f.canUseDesktopFileTool).not.toHaveBeenCalled();
    f.localSourceRoot.mockResolvedValue('folder');
    await expect(f.discover(request)).resolves.toMatchObject({ loadedTools: [files, share] });
    f.canUseDesktopFileTool.mockImplementation((id) => id !== share);
    await expect(f.discover({ names: [share] })).rejects.toThrow('Only tools currently available');
    await expect(f.discover({ names: [files] })).resolves.toMatchObject({ loadedTools: [files] });
    f.localSourceRoot.mockResolvedValue(null);
    await expect(f.discover({ names: [files] })).rejects.toThrow('Only tools currently available');
  } finally {
    await f.native.close();
  }
});

it('discovers definitions on demand only for a live local source folder', async () => {
  const { id, schema } = localFileDefinition;
  const args = { path: 'src/page.tsx', expectedVersion: 1, line: 4, column: 3 };
  expect(schema.safeParse(args).success).toBe(true);
  for (const extra of [
    { path: '../page.tsx' },
    { expectedVersion: 0 },
    { line: 0 },
    { column: 0 },
    { projectId: 'other' }
  ])
    expect(schema.safeParse({ ...args, ...extra }).success).toBe(false);
  expect(isWebApplicationTool(id)).toBe(false);
  expect(supportsPeerProjectFileCall(id)).toBe(false);
  expect(projectFileDeclaration('project.files.definition')).toBeUndefined();
  let reason: string | undefined;
  const f = await fixture(id, 'files.read', async () => reason);
  const request = { names: [id] };
  try {
    f.run.executionKind = 'harness';
    desktopOwner(f, 'local-owner');
    await expect(f.discover(request)).rejects.toThrow('Only tools currently available');
    f.localSourceRoot.mockResolvedValue('folder');
    await expect(f.discover(request)).resolves.toMatchObject({ loadedTools: [id] });
    reason = 'Complete the pending analysis.';
    await expect(f.discover(request)).resolves.toMatchObject({
      loadedTools: [],
      nextAction: reason
    });
    reason = undefined;
    f.run.parentRunId = 'parent';
    await expect(f.discover(request)).rejects.toThrow('Only tools currently available');
  } finally {
    await f.native.close();
  }
});

it('loads local name search only for the desktop owner or its resident installation in the private home session', async () => {
  const home = { ...AGENT_IDS, ownerId: 'local-owner', ownerUserId: 'owner' };
  const folders = { canSearchPaths: vi.fn(async () => true) };
  const residentFor = vi.fn(async (tenant: string, session: string) =>
    tenant === 'tenant' && session === 'session' ? home : null
  );
  const search = { names: ['local.paths.search'] };
  expect(builtinCapabilityOwner(search.names[0]!)).toBe('desktop-files');
  expect(isWebApplicationTool(search.names[0]!)).toBe(false);
  expect(supportsPeerProjectFileCall(search.names[0]!)).toBe(false);
  const f = await fixture(
    search.names[0]!,
    'files.read',
    undefined,
    async () => 'desktop',
    localPathSearchAccess(folders, residentFor)
  );
  try {
    const principal = desktopOwner(f, home.ownerId);
    await expect(f.discover(search)).resolves.toMatchObject({ loadedTools: search.names });
    const agent = {
      ...AGENT_IDS,
      capabilityPolicy: 'session' as const,
      installationVersion: 1,
      revisionDigest: RELEASE_DIGESTS.revision,
      candidateDigest: RELEASE_DIGESTS.candidate,
      behaviorDigest: RELEASE_DIGESTS.behavior,
      compilerVersion: '1'
    };
    f.run.binding = { ...f.run.binding!, agent };
    await expect(f.discover(search)).resolves.toMatchObject({ loadedTools: search.names });
    for (const field of ['ownerId', 'ownerUserId', 'agentId', 'installationId'] as const) {
      residentFor.mockResolvedValueOnce({ ...home, [field]: 'other' });
      await expect(f.discover(search)).rejects.toThrow('Only tools currently available');
    }
    f.run.input.sessionContext = { ...f.run.input.sessionContext!, sessionId: 'other-session' };
    await expect(f.discover(search)).rejects.toThrow('Only tools currently available');
    f.run.input.sessionContext = { ...f.run.input.sessionContext, sessionId: 'session' };
    folders.canSearchPaths.mockResolvedValueOnce(false);
    await expect(f.discover(search)).rejects.toThrow('Only tools currently available');
    f.run.input.principal = { ...principal, source: 'automation' };
    await expect(f.discover(search)).rejects.toThrow('Only tools currently available');
    f.run.input.principal = principal;
    f.run.parentRunId = 'delegating-run';
    await expect(f.discover(search)).rejects.toThrow('Only tools currently available');
  } finally {
    await f.native.close();
  }
});

it('explains deferred project reads only when otherwise available and loads them after analysis', async () => {
  let reason: string | undefined = 'Run the selected analysis first.';
  const f = await fixture('workspace.files.read', 'files.read', async () => reason);
  try {
    f.definitions[0]!.description =
      'Read files in the project or folder authorized for this workspace.';
    f.definitions[1]!.description = 'read remote project files';
    const exact = { names: ['workspace.files.read'] };
    const purpose = { query: '项目文件 读取 read project file' };
    const deferred = { loadedTools: [], nextAction: reason };
    expect(await f.discover(exact)).toMatchObject(deferred);
    expect(await f.discover(purpose)).toMatchObject({
      loadedTools: ['files.read'],
      nextAction: reason
    });
    expect(await f.discover({ query: 'remote files read' })).toMatchObject({
      loadedTools: ['files.read'],
      nextTool: 'files.read',
      nextAction: 'Use this loaded operation directly.'
    });
    expect(await f.discover({ names: ['workspace.files.read', 'files.read'] })).toMatchObject({
      loadedTools: ['files.read'],
      nextAction: reason
    });
    f.block('files.read');
    expect(await f.discover(purpose)).toMatchObject(deferred);
    await expect(f.discover({ names: ['files.read'] })).rejects.toThrow(
      'Only tools currently available'
    );
    reason = undefined;
    expect(await f.discover(exact)).toMatchObject({ loadedTools: ['workspace.files.read'] });
    reason = deferred.nextAction;
    f.block('workspace.files.read');
    await expect(f.discover(exact)).rejects.toThrow('Only tools currently available');
    expect((await f.discover(purpose)).nextAction).not.toBe(reason);
  } finally {
    await f.native.close();
  }
});

it('uses session approval for Feishu and other bound connectors independently of legacy permissions', async () => {
  const f = await fixture('connector.feishu-calendar.read-events', 'connector.github.create-pull');
  try {
    const read = f.definitions[0]!;
    const write = f.definitions[1]!;
    write.sideEffect = 'external-unknown';
    f.run.binding = {
      ...f.run.binding!,
      tools: f.run.binding!.tools.map((tool) => {
        const { connectorId, operationId } = parseConnectorCapability(tool.capability)!;
        return {
          ...tool,
          operations: [operationId],
          connector: {
            connectorId,
            connectionId: null,
            unbound: true,
            ownerAccountId: null,
            accountLabel: null,
            visibility: 'personal',
            grantedOperations: [operationId]
          }
        };
      })
    };
    // A standing denial, a refused request and a previously granted operation
    // must all be irrelevant to the current connector policy.
    f.enabled.clear();
    f.storage.refused = vi.fn(async () => true);
    f.storage.taskGrant = vi.fn(async () => ({
      scope: {
        kind: 'resources' as const,
        contextIds: ['owner'],
        definitionDigest: permissionDigest(write.schema)
      },
      settingsRevision: 0,
      policyRevision: 0
    }));
    const policy = createRunToolApprovalPolicy(
      { getRun: async () => f.run, revalidateSessionRun: async () => ({ ok: true }) },
      { waiver: async () => null },
      f.permissions,
      permissionControl
    );
    const review = vi.fn(async () => ({ choice: 'ask' as const, reason: '请确认本次写入。' }));
    const decide = (tool: SystemCapability) =>
      policy({
        runId: f.run.id,
        tenantId: f.run.tenantId,
        capabilityId: tool.id,
        toolName: tool.id,
        arguments: {},
        sideEffect: tool.sideEffect,
        signal: new AbortController().signal,
        review
      });
    const ids = [read.id, write.id];
    expect(await f.permissions.discoverable(f.run, ids)).toEqual(new Set(ids));
    expect(await f.permissions.offer(f.run, read.id, {})).toMatchObject({
      providerEnabled: true,
      canRemember: false,
      canAllowTask: false
    });
    f.run.input.approvalMode = 'on_risk';
    expect(await decide(read)).toMatchObject({ kind: 'allow' });
    expect(await decide(write)).toMatchObject({
      kind: 'ask',
      approvalReason: 'operation-confirmation',
      reason: '请确认本次写入。'
    });
    expect(review).toHaveBeenCalledOnce();
    f.run.input.approvalMode = 'always_ask';
    expect(await decide(read)).toMatchObject({
      kind: 'ask',
      approvalReason: 'operation-confirmation'
    });
    expect(f.storage.settings).not.toHaveBeenCalled();
    expect(f.storage.refused).not.toHaveBeenCalled();
    expect(f.storage.taskGrant).not.toHaveBeenCalled();

    f.run.binding = { ...f.run.binding, tools: f.run.binding.tools.slice(0, 1) };
    expect(await decide(write)).toMatchObject({ kind: 'deny' });
    f.block();
    expect(await decide(read)).toMatchObject({ kind: 'deny' });
  } finally {
    await f.native.close();
  }
});

it('accepts purpose text with exact names without broadening authorization or discovery', async () => {
  const f = await fixture();
  try {
    expect(
      await f.discover({ names: ['workspace.files.read'], query: 'read files' })
    ).toMatchObject({
      loadedTools: ['workspace.files.read'],
      hasMore: false
    });
    f.run.binding = { ...f.run.binding!, tools: f.run.binding!.tools.slice(0, 1) };
    await expect(f.discover({ names: ['files.read'], query: 'read files' })).rejects.toThrow(
      'Only tools currently available'
    );
  } finally {
    await f.native.close();
  }
});

it('continues searching after a denied best match without authorizing unrelated operations', async () => {
  const f = await fixture();
  try {
    f.definitions.reverse();
    f.block('files.read');
    expect(await f.discover({ query: 'read files', limit: 1 })).toMatchObject({
      loadedTools: ['workspace.files.read'],
      hasMore: false
    });
    expect(f.storage.resourceAccess).toHaveBeenCalledWith(
      ['files.read'],
      ['tenant'],
      'account',
      f.run
    );
    expect(f.storage.resourceAccess).toHaveBeenCalledWith(
      ['workspace.files.read'],
      ['tenant'],
      'account',
      f.run
    );
    expect(f.storage.settings).not.toHaveBeenCalled();
  } finally {
    await f.native.close();
  }
});

// Regression: a model asking for limit: 40 (as agent.result allows) must not be
// refused by a tighter tools.load cap; only values beyond the shared 50 cap fail.
it('accepts discovery limits up to 50 and refuses 51', async () => {
  const f = await fixture();
  try {
    await expect(f.discover({ module: 'workspace-files', limit: 40 })).resolves.toMatchObject({
      module: 'workspace-files',
      operations: ['workspace.files.read']
    });
    expect(f.tool.schema.safeParse({ module: 'workspace-files', limit: 50 }).success).toBe(true);
    expect(f.tool.schema.safeParse({ module: 'workspace-files', limit: 51 }).success).toBe(false);
  } finally {
    await f.native.close();
  }
});

it.each(['policy', 'contract', 'tenant'] as const)(
  'uses the execution offer rules for %s changes',
  async (change) => {
    const f = await fixture();
    try {
      expect(await f.permissions.discoverable(f.run, ['workspace.files.read'])).toEqual(
        new Set(['workspace.files.read'])
      );
      const original = (await f.permissions.offer(f.run, 'workspace.files.read', {}))!;
      if (change === 'policy') f.block();
      if (change === 'contract')
        f.definitions[0]!.schema = { type: 'object', required: ['newContract'] };
      if (change === 'tenant') f.definitions[0]!.tenantId = 'other-tenant';
      const offer = await f.permissions.offer(f.run, 'workspace.files.read', { path: 'README.md' });
      if (change === 'contract') {
        expect(await f.permissions.discoverable(f.run, ['workspace.files.read'])).toEqual(
          new Set(['workspace.files.read'])
        );
        expect(await f.permissions.allows('owner', original, f.run)).toBe(false);
        expect(await f.permissions.allows('owner', offer!, f.run)).toBe(true);
      } else {
        expect(await f.permissions.discoverable(f.run, ['workspace.files.read'])).toEqual(
          new Set()
        );
        expect(offer).toBeNull();
      }
    } finally {
      await f.native.close();
    }
  }
);

it('refuses a project file call without its application declaration even with a matching per-call receipt', async () => {
  const f = await fixture();
  try {
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    f.storage.approvedCall = async () => ({
      tool: 'workspace.files.read',
      args: { path: 'README.md' },
      decidedBy: 'owner'
    });
    await expect(
      f.permissions.assertCall(
        f.run,
        'workspace.files.read',
        { path: 'README.md' },
        'approved-call'
      )
    ).rejects.toThrow('application_call_declaration_required');
  } finally {
    await f.native.close();
  }
});

it('requires exact approval in always-ask mode even with a legacy allow or task grant', async () => {
  const f = await fixture('fixture.read', 'fixture.other.read');
  try {
    f.run.input.approvalMode = 'always_ask';
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    f.storage.approvedCall = vi.fn(async (_run, call) =>
      call === 'approved-call'
        ? {
            tool: 'fixture.read',
            args: { path: 'README.md' },
            decidedBy: 'owner'
          }
        : null
    );
    const discovered = await f.discover({ query: 'read files' });
    expect(discovered).toMatchObject({
      loadedTools: expect.arrayContaining(['fixture.other.read', 'fixture.read'])
    });
    const offer = await f.permissions.offer(f.run, 'fixture.read', { path: 'README.md' });
    expect(offer).toMatchObject({ canAllowTask: false, confirmationRequired: true });
    expect(await f.permissions.allows('owner', offer!, f.run)).toBe(true);
    f.storage.taskGrant = vi.fn(async () => ({
      scope: offer!.scope,
      settingsRevision: 0,
      policyRevision: 0
    }));
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'not-approved')
    ).rejects.toThrow('capability_permission_denied');
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'approved-call')
    ).resolves.toMatchObject({ capability: 'fixture.read' });
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'secret.txt' }, 'approved-call')
    ).rejects.toThrow('capability_permission_denied');
    await expect(
      f.permissions.assertCall(f.run, 'fixture.other.read', { path: 'README.md' }, 'approved-call')
    ).rejects.toThrow('capability_permission_denied');
    f.storage.grantDecision = vi.fn(async () => true);
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'approved-call')
    ).rejects.toThrow('capability_permission_denied');
    f.storage.grantDecision = vi.fn(async () => false);
    const binding = f.run.binding;
    f.run.binding = { ...binding!, tools: [] };
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'approved-call')
    ).rejects.toThrow('capability_permission_denied');
    f.run.binding = binding;
    f.block();
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'approved-call')
    ).rejects.toThrow('capability_permission_denied');
  } finally {
    await f.native.close();
  }
});

it('allows interactive automation lookups without a grant and rechecks denial at dispatch', async () => {
  const f = await fixture('automation.get', 'automation.update');
  try {
    for (const definition of f.definitions)
      definition.provider = { kind: 'builtin', id: '@keeco/automation', name: '自动化' };
    f.definitions[1]!.sideEffect = 'idempotent';
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    const args = { taskId: 'weekly-report' };
    const read = () => f.permissions.assertCall(f.run, 'automation.get', args);
    await expect(read()).resolves.toMatchObject({ capability: 'automation.get' });
    await expect(f.permissions.assertCall(f.run, 'automation.update', args)).rejects.toThrow(
      'capability_permission_denied'
    );

    const principal = f.run.input.principal!;
    f.run.input.principal = { ...principal, source: 'automation' };
    await expect(read()).rejects.toThrow('capability_permission_denied');
    f.run.input.principal = principal;
    vi.mocked(f.storage.settings).mockResolvedValue([
      {
        capability: 'automation.get',
        enabled: false,
        mode: 'deny',
        revision: 1,
        authorization_scope: null
      }
    ]);
    await expect(read()).resolves.toMatchObject({ capability: 'automation.get' });
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    f.block();
    await expect(read()).rejects.toThrow('capability_permission_denied');
  } finally {
    await f.native.close();
  }
});

it.each([
  { id: 'tools.load', args: { query: 'web search fetch public webpage' }, effect: 'none' },
  { id: 'session.question', args: { question: '哪个集市？' }, effect: 'idempotent' },
  { id: 'agent.plan', args: {}, effect: 'idempotent' },
  { id: 'genui.publish', args: {}, effect: 'idempotent' }
] as const)(
  'allows bound $id in a live session without granting enterprise resource use',
  async ({ id, args, effect }) => {
    const f = await fixture(id, 'web.search');
    try {
      f.run.input.approvalMode = 'on_risk';
      const definition = f.definitions[0]!;
      definition.sideEffect = effect;
      definition.provider = builtinCapabilityProvider({ name: id })!;
      vi.mocked(f.storage.resourceAccess).mockResolvedValue([]);
      vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
      const approve = createRunToolApprovalPolicy(
        { getRun: f.storage.getRun, revalidateSessionRun: async () => ({ ok: true as const }) },
        createSessionApprovalPolicy({}),
        f.permissions,
        permissionControl
      );
      const decide = () =>
        approve({
          runId: f.run.id,
          tenantId: f.run.tenantId,
          capabilityId: id,
          toolName: id,
          arguments: args,
          toolSchema: definition.schema,
          sideEffect: effect,
          signal: new AbortController().signal
        });
      expect(await decide()).toMatchObject({ kind: 'allow' });
      await expect(f.permissions.assertCall(f.run, id, args)).resolves.toMatchObject({
        capability: id
      });
      expect(await f.permissions.discoverable(f.run, [id, 'web.search'])).toEqual(new Set([id]));
      expect(await f.permissions.offer(f.run, 'web.search', {})).toBeNull();
      await expect(f.discover({ names: ['web.search'] })).rejects.toThrow(
        'Only tools currently available'
      );

      const binding = f.run.binding!;
      f.run.binding = { ...binding, tools: [] };
      expect(await decide()).toMatchObject({ kind: 'deny' });
      f.run.binding = binding;
      vi.mocked(f.storage.identity).mockResolvedValueOnce({ accountId: 'account', contexts: [] });
      expect(await decide()).toMatchObject({ kind: 'deny' });
    } finally {
      await f.native.close();
    }
  }
);

it('keeps trusted conversation discovery available without a global grant despite a historical disable of session foundations', async () => {
  const f = await fixture();
  try {
    f.definitions.push({
      ...f.definitions[0]!,
      id: 'tools.load',
      capability: 'tools.load'
    });
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    const offer = await f.permissions.offer(f.run, 'tools.load', {
      query: 'PowerPoint PPT presentation create'
    });
    expect(offer).toMatchObject({ confirmationRequired: false });
    expect(await f.permissions.allows('owner', offer!, f.run)).toBe(true);
    vi.mocked(f.storage.settings).mockResolvedValue([
      { capability: 'tools.load', enabled: false, revision: 1, authorization_scope: null }
    ]);
    expect(await f.permissions.offer(f.run, 'tools.load', {})).not.toBeNull();
    expect(await f.permissions.allows('owner', offer!, f.run)).toBe(true);
  } finally {
    await f.native.close();
  }
});

it('revalidates approved arguments with schema defaults without allowing supplied argument changes', async () => {
  const f = await fixture('fixture.read', 'fixture.other.read');
  try {
    vi.mocked(f.storage.settings).mockResolvedValue([]);
    f.run.input.approvalMode = 'always_ask';
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    f.definitions[0]!.schema = {
      type: 'object',
      properties: { limit: { type: 'integer', default: 10 } }
    };
    f.storage.approvedCall = async () => ({
      tool: 'fixture.read',
      args: { path: 'README.md' },
      decidedBy: 'owner'
    });
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md', limit: 10 }, 'call')
    ).resolves.toMatchObject({ capability: 'fixture.read' });
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md', limit: 20 }, 'call')
    ).rejects.toThrow('capability_permission_denied');
  } finally {
    await f.native.close();
  }
});

it('automatically reads a bound capability under auto-review despite old account and task refusals', async () => {
  const f = await fixture('fixture.read', 'fixture.other.read');
  try {
    vi.mocked(f.storage.settings).mockResolvedValue([
      {
        capability: 'fixture.read',
        enabled: false,
        mode: 'deny',
        revision: 3,
        authorization_scope: null
      }
    ]);
    f.run.input.approvalMode = 'on_risk';
    vi.mocked(f.storage.getRun).mockResolvedValue(f.run);
    f.storage.refused = vi.fn(async () => true);
    const offer = await f.permissions.offer(f.run, 'fixture.read', { path: 'README.md' });
    expect(offer).toMatchObject({ confirmationRequired: false });
    await expect(
      f.permissions.assertCall(f.run, 'fixture.read', { path: 'README.md' }, 'call')
    ).resolves.toMatchObject({ capability: 'fixture.read' });
    expect(f.storage.refused).not.toHaveBeenCalled();
    expect(f.storage.settings).not.toHaveBeenCalled();
    f.block();
    expect(await f.permissions.offer(f.run, 'fixture.read', { path: 'README.md' })).toBeNull();
  } finally {
    await f.native.close();
  }
});

it.each(['office.capabilities', 'office.use'])(
  'permits only Office metadata for %s and keeps metadata separate from user-resource operations',
  async (capability) => {
    const f = await fixture();
    try {
      f.definitions.push({ ...f.definitions[0]!, id: capability, capability });
      vi.mocked(f.storage.settings).mockResolvedValue([]);
      const args = capability === 'office.use' ? { operation: 'capabilities' } : {};
      const offer = await f.permissions.offer(f.run, capability, args);
      expect(offer).toMatchObject({ confirmationRequired: false });
      expect(await f.permissions.allows('owner', offer!, f.run, args)).toBe(true);
      if (capability === 'office.use') {
        const read = await f.permissions.offer(f.run, capability, {
          operation: 'read',
          arguments: { documentId: 'document' }
        });
        expect(read).not.toBeNull();
        expect(await f.permissions.allows('owner', read!, f.run, { operation: 'read' })).toBe(
          false
        );
        expect(await f.permissions.allows('owner', offer!, f.run, {})).toBe(false);
      }
      vi.mocked(f.storage.settings).mockResolvedValue([
        { capability, enabled: false, mode: 'unset', revision: 1, authorization_scope: null }
      ]);
      expect(await f.permissions.offer(f.run, capability, args)).not.toBeNull();
      expect(await f.permissions.allows('owner', offer!, f.run, args)).toBe(true);
      vi.mocked(f.storage.settings).mockResolvedValue([
        { capability, enabled: false, mode: 'deny', revision: 2, authorization_scope: null }
      ]);
      expect(await f.permissions.offer(f.run, capability, args)).not.toBeNull();
      expect(await f.permissions.allows('owner', offer!, f.run, args)).toBe(true);
      vi.mocked(f.storage.settings).mockResolvedValue([]);
      f.block();
      expect(await f.permissions.offer(f.run, capability, args)).toBeNull();
    } finally {
      await f.native.close();
    }
  }
);

it('lists and searches the currently discoverable operations by their owning module', async () => {
  const f = await fixture('skill-hub.request_install', 'workspace.files.write');
  try {
    expect(await f.discover({ overview: true })).toEqual({
      modules: [
        { module: 'skills', operations: 1 },
        { module: 'workspace-files', operations: 1 }
      ]
    });
    expect(await f.discover({ module: 'skills' })).toEqual({
      module: 'skills',
      operations: ['skill-hub.request_install']
    });
    expect(await f.discover({ module: 'skills', query: 'install' })).toMatchObject({
      loadedTools: ['skill-hub.request_install']
    });
    expect(await f.discover({ module: 'workspace-files' })).toEqual({
      module: 'workspace-files',
      operations: ['workspace.files.write']
    });
    f.block();
    expect(await f.discover({ overview: true })).toEqual({ modules: [] });
  } finally {
    await f.native.close();
  }
});

it('builds each discovery catalog from one scoped registry view and the current binding', async () => {
  const f = await preparedGeneration('discovery-view');
  const { run } = await evidenceFixture();
  const ids = Array.from({ length: 80 }, (_, i) => 'fixture.read' + i);
  const invoke = vi.fn<NativeToolInvoker>(async () => ({}));
  try {
    const definitions = defineNativeToolDefinitions({
      specs: ['tools.load', 'plugins.search', ...ids].map((id) => ({
        id,
        description: id,
        schema: { type: 'object' },
        sideEffect: 'none'
      })),
      runFor: async () => run,
      invoke
    });
    for (const definition of definitions) f.tools.register(definition);
    const session = Session.create(SessionId('discovery-agent'));
    const agent = { id: session.id, session, ctx: f.generation.internalContext() };
    const exec = {
      callId: 'discovery',
      signal: new AbortController().signal,
      agent
    } as unknown as Parameters<NonNullable<ToolDefinition['execute']>>[1];
    const snapshot = vi.spyOn(f.tools, 'schemaEntries');
    const lookup = vi.spyOn(f.tools, 'get');
    for (const [i, discovery] of definitions.slice(0, 2).entries()) {
      const allowed = ids.filter((_, idx) => idx % 2 === i);
      run.binding = {
        ...run.binding!,
        tools: allowed.map((capability) => ({
          capability,
          capabilityVersion: '1',
          operations: [],
          plugin: null
        }))
      };
      await discovery.execute!({}, exec);
      expect(invoke.mock.lastCall?.[4]?.toolCatalog?.map((row) => row.id)).toEqual(allowed);
    }
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    await f.host.close();
  }
});
