import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  createConnectionPlugin,
  DesktopExternalAgentDiscovery,
  externalAgentDelegationPlatformSupported
} from '@keeco/plugins/external-agents';
import { newEntityId } from '@keeco/ids';
import { sessionSubmissionRequestSchema } from '@keeco/contracts';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import { buildExecutionBinding, type AgentRunService, type RunStore } from '@keeco/agent-runtime';
import {
  createMemorySessionCore,
  InMemorySessionStore,
  InMemorySessionAdmission,
  SessionService
} from '@keeco/session';

const roots: string[] = [];
it('persists the executor with the input and rejects token reuse for another provider', async () => {
  const core = createMemorySessionCore();
  const admission = new InMemorySessionAdmission(core);
  const preflight = vi.fn(async () => ({ ok: true as const }));
  const service = new SessionService({
    store: new InMemorySessionStore(core),
    admission,
    execution: {
      preflight,
      submitRun: async () => ({ outcome: 'created', runId: newEntityId() }),
      cancelRun: async () => true
    }
  });
  const scope = { tenantId: newEntityId(), workspaceId: newEntityId() };
  const actor = { type: 'human' as const, id: newEntityId(), authorityCeiling: scope };
  const token = (await service.createDraft(scope.tenantId, actor)).submissionToken;
  const request = {
    submissionToken: token,
    kind: 'advance' as const,
    externalAgent: 'codex' as const,
    text: '@codex task'
  };
  const accepted = await service.submit(scope, actor, request);
  expect(accepted.ok).toBe(true);
  if (!accepted.ok) throw new Error('admission failed');
  const inputs = await admission.listInputs(scope, accepted.sessionId, { limit: 10 });
  expect(inputs[0]?.authorityCeiling).toMatchObject({ externalAgent: 'codex' });
  expect(preflight).toHaveBeenCalledWith(expect.objectContaining({ externalAgent: 'codex' }));
  expect(
    await service.submit(scope, actor, { ...request, externalAgent: 'opencode' })
  ).toMatchObject({ ok: false, status: 409 });
});

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
it('refreshes installation and removal without executing a candidate or requiring restart', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-discovery-'));
  roots.push(root);
  const executable = join(root, 'codex');
  const discovery = new DesktopExternalAgentDiscovery(
    {
      codex: {
        executable,
        home: join(root, 'profile'),
        workspaceRoot: join(root, 'work'),
        writable: false,
        timeoutMs: 1000
      },
      claudeCode: null,
      opencode: null
    },
    root,
    root,
    undefined,
    // The assertion is that installation changes are visible without a
    // restart, so this scenario disables the in-process scan cache.
    { cacheTtlMs: 0 }
  );
  expect((await discovery.scan())[0]).toMatchObject({
    connectionProtocol: 'Codex App Server',
    installed: false,
    state: 'not-installed',
    available: false
  });
  expect(discovery.capabilityAvailability('external.codex.run')).toMatchObject({
    registered: false
  });
  await expect(discovery.require('codex')).rejects.toThrow('not-installed');
  // Windows without symlink privilege: a plain file at the candidate path is
  // the same detection evidence (regular file found at a search location).
  await symlink(process.execPath, executable).catch(() => writeFile(executable, 'binary stub'));
  expect((await discovery.scan())[0]).toMatchObject({ installed: true });
  expect((await discovery.scan())[1]).toMatchObject({ state: 'disabled' });
  await rm(executable);
  expect((await discovery.scan())[0]).toMatchObject({ installed: false, available: false });
});

it('discovers installed OpenCode before the account-specific setup gate', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-discovery-'));
  roots.push(root);
  const discovery = new DesktopExternalAgentDiscovery(
    {
      codex: null,
      claudeCode: null,
      opencode: {
        executable: process.execPath,
        home: join(root, 'profile'),
        workspaceRoot: join(root, 'work'),
        writable: false,
        timeoutMs: 1000,
        egressHosts: []
      }
    },
    root,
    root
  );
  expect((await discovery.scan())[2]).toMatchObject({
    installed: true,
    available: process.platform === 'darwin',
    authentication: 'not-checked'
  });
});

const body = {
  submissionToken: 'test-submission-token-123',
  kind: 'advance',
  text: '@codex review this',
  externalAgent: 'codex'
};
it('accepts a provider alias separately from entity IDs and rejects mixed or unsupported selections', () => {
  expect(sessionSubmissionRequestSchema.safeParse(body).success).toBe(true);
  for (const extra of [
    { externalAgent: 'unknown' },
    { agentId: newEntityId() },
    { kind: 'context' },
    { kind: 'steer', targetRunId: newEntityId() },
    { attachmentVersionIds: [newEntityId()] },
    { content: [{ type: 'attachment', versionId: newEntityId() }] }
  ])
    expect(sessionSubmissionRequestSchema.safeParse({ ...body, ...extra }).success).toBe(false);
});

it('omits run from the session binding where the platform delegation rule fails and keeps status', () => {
  // The gate mirrors scan()'s supported rule: ACP providers delegate only on
  // darwin, codex/claude-code and the remaining desktop providers never on win32.
  expect(externalAgentDelegationPlatformSupported('cursor')).toBe(process.platform === 'darwin');
  expect(externalAgentDelegationPlatformSupported('codex')).toBe(process.platform !== 'win32');
  expect(externalAgentDelegationPlatformSupported('claude-code')).toBe(
    process.platform !== 'win32'
  );
  const plugin = createConnectionPlugin({
    config: { timeoutMs: 1000 },
    provider: 'codex',
    service: 'codexConnection',
    name: 'keeco-codex-connection-binding-test',
    capabilities: {
      run: 'external.codex.run',
      status: 'external.codex.status',
      reconcile: 'external.codex.reconcile'
    },
    runDescription: 'test run delegation description',
    reconcileDescription: 'test reconcile description',
    create: () => {
      throw new Error('unused during binding');
    },
    store: {} as never,
    runs: {} as never,
    authority: {} as never
  });
  const ids = plugin.sessionTools({ get: () => undefined } as never).map((tool) => tool.id);
  expect(ids).toContain('external.codex.status');
  expect(ids).toContain('external.codex.reconcile');
  if (externalAgentDelegationPlatformSupported('codex'))
    expect(ids).toContain('external.codex.run');
  else expect(ids).not.toContain('external.codex.run');
});

it('refuses cloud, unavailable and non-human selection before preparing execution; scopes desktop tools', async () => {
  const principal = {
    tenantId: newEntityId(),
    workspaceId: newEntityId(),
    subject: { kind: 'user' as const, id: newEntityId() },
    source: 'http-session' as const,
    delegatedBy: null
  };
  const prepare = vi.fn(async (_input: unknown) => ({
    outcome: 'resolved',
    model: { identifier: 'test-model' },
    binding: buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      tools: [],
      skills: [],
      budget: { maxCalls: 4, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    })
  }));
  const options = {
    runs: { prepareSessionExecution: prepare } as unknown as AgentRunService,
    runStore: { getRun: async () => null } as unknown as RunStore,
    workspaceId: principal.workspaceId,
    recordedResults: recordedResultFacts,
    nativeTools: ['external.codex.run', 'external.opencode.run', 'files.read']
  };
  const input = {
    kind: 'advance' as const,
    idempotencyKey: 'test',
    prompt: body.text,
    plugins: [],
    actor: {
      type: 'human' as const,
      id: principal.subject.id,
      authorityCeiling: { tenantId: principal.tenantId, workspaceId: principal.workspaceId }
    },
    externalAgent: 'codex' as const
  };
  expect(await createAgentRunSessionExecutionPort(options).preflight(input)).toMatchObject({
    ok: false
  });
  const require = vi.fn(async (): Promise<void> => {
    throw new Error('missing');
  });
  const port = createAgentRunSessionExecutionPort({
    ...options,
    externalAgents: { require }
  });
  expect(await port.preflight(input)).toMatchObject({ ok: false });
  expect(prepare).not.toHaveBeenCalled();
  require.mockImplementation(async () => {});
  expect(
    await port.preflight({ ...input, actor: { ...input.actor, type: 'agent' } })
  ).toMatchObject({ ok: false });
  expect(await port.preflight(input)).toMatchObject({ ok: true });
  expect(prepare.mock.calls[0]?.[0]).toMatchObject({
    tools: ['external.codex.run']
  });
  const registered = `registered:${newEntityId()}` as const;
  expect(await port.preflight({ ...input, externalAgent: registered })).toMatchObject({ ok: true });
  expect(require).toHaveBeenLastCalledWith(expect.anything(), registered);
  expect(prepare.mock.calls.at(-1)?.[0]).toMatchObject({ tools: ['external.registered.run'] });
});

it.each([true, false])(
  'reports WorkBuddy protocol from the selected nativeConfiguration=%s path',
  async (nativeConfiguration) => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-workbuddy-label-'));
    roots.push(root);
    const discovery = new DesktopExternalAgentDiscovery({}, root, root);
    vi.spyOn(discovery, 'configuration').mockImplementation(async (provider) =>
      provider === 'workbuddy'
        ? {
            provider,
            nativeConfiguration,
            executable: process.execPath,
            entrypoint: 'fixture',
            resourceRoot: root,
            home: root,
            workspaceRoot: root,
            writable: false,
            timeoutMs: 1000,
            egressHosts: []
          }
        : null
    );
    expect(
      (await discovery.scan()).find((item) => item.provider === 'workbuddy')?.connectionProtocol
    ).toBe(nativeConfiguration ? 'ACP · Streamable HTTP' : 'A2A · stdio');
  }
);
