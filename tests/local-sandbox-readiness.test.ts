import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { createLocalSandboxReadiness } from '../packages/execution-plane/src/local-sandbox-readiness.js';
import {
  CapabilityPermissions,
  NativeAgentTools,
  permissionDigest,
  type CapabilityPermissionStorage
} from '@keeco/execution-plane';
import { createRunToolApprovalPolicyCore } from '../packages/execution-plane/src/harness/approval-core.js';
import type { SystemCapability } from '../packages/execution-plane/src/system-capability-catalog.js';
import { evidenceFixture } from './fixtures/session-evidence.js';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createLocalCodeSandbox,
  createNativeCodeSandbox
} from '../packages/execution-plane/src/local-code-sandbox.js';
import { createLocalSnapshotSandbox } from '../packages/execution-plane/src/local-snapshot-sandbox.js';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { capabilityDiscoveryTool } from '../packages/plugins/src/modules/sessions/capability-discovery.js';
import { permissionControl } from './helpers/permission-policy.js';
vi.mock('../packages/execution-plane/src/local-snapshot-sandbox.js', () => ({
  createLocalSnapshotSandbox: vi.fn(async () => {
    throw new Error('fixture-container-boundary');
  })
}));

const imageId = `sha256:${'a'.repeat(64)}`;
it.each(['docker_missing', 'docker_unavailable', 'image_unavailable'] as const)(
  'bounds and refreshes %s without affecting files or receipts',
  async (failure) => {
    let time = 0,
      broken = true;
    const execute = vi.fn(async (args: string[]) => {
      if (broken && (failure !== 'image_unavailable' || args[0] === 'image'))
        throw Object.assign(new Error('untrusted stderr'), {
          code: failure === 'docker_missing' ? 'ENOENT' : 1
        });
      return args[0] === 'image' ? imageId : '29.0';
    });
    const owner = createLocalSandboxReadiness('pinned-image', { execute, now: () => time });
    const refreshed = await owner.refresh();
    if (refreshed.ready) throw new Error('expected sandbox readiness failure');
    const { message } = refreshed;
    expect(message).not.toBe('');
    // Every failure carries the next concrete remediation step, not just the dead end.
    if (failure === 'docker_missing') {
      expect(message).toContain('未找到 Docker');
      expect(message).toContain('Docker Desktop');
    }
    if (failure === 'docker_unavailable') {
      expect(message).toContain('无法连接 Docker');
      expect(message).toContain('docker version');
    }
    if (failure === 'image_unavailable') {
      expect(message).toContain('项目运行时镜像尚未准备好');
      expect(message).toContain('docker build -t keeco-project-runtime:local');
      expect(message).toContain('deploy/project-runtime.Dockerfile');
    }
    expect(owner.capabilityAvailability('project.process.run')).toMatchObject({
      registered: false
    });
    expect(owner.capabilityAvailability('project.process.review')).toEqual({});
    expect(owner.capabilityAvailability('workspace.files.read')).toEqual({});
    const calls = execute.mock.calls.length;
    await Promise.all(Array.from({ length: 20 }, () => owner.refresh()));
    expect(execute).toHaveBeenCalledTimes(calls);
    broken = false;
    time = 5001;
    await Promise.all(Array.from({ length: 20 }, () => owner.refresh()));
    expect(execute).toHaveBeenCalledTimes(calls + 2);
    expect(owner.capabilityAvailability('project.process.run')).toEqual({});
    // Execution's forced check cannot trust the recently successful discovery.
    broken = true;
    expect(await owner.refresh(true)).toMatchObject({ ready: false, code: failure });
    owner.close();
    expect(await owner.refresh()).toMatchObject({ ready: false, code: 'closed' });
  }
);

it('coalesces in-flight checks and cannot publish ready after owner shutdown', async () => {
  let resolve!: (value: string) => void;
  const execute = vi.fn(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      })
  );
  const owner = createLocalSandboxReadiness('image', { execute });
  const waiting = [owner.refresh(), owner.refresh(), owner.refresh(true)];
  expect(execute).toHaveBeenCalledTimes(1);
  owner.close();
  resolve('29.0');
  await Promise.resolve();
  // A closed lifetime must prevent starting another probe, even if the injected
  // transport ignores abort.
  await Promise.resolve();
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await Promise.all(waiting)).toEqual(
    Array(3).fill(expect.objectContaining({ ready: false, code: 'closed' }))
  );
});

it('refuses the native sandbox on a platform without one and names the Docker alternative', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const provider = createNativeCodeSandbox();
  try {
    expect(provider.readiness.capabilityAvailability('project.process.run')).toEqual({
      registered: false,
      unavailableReason: expect.stringContaining('Docker')
    });
    expect(await provider.readiness.refresh(true)).toMatchObject({
      ready: false,
      code: 'native_unsupported'
    });
    await expect(
      provider.run({
        directory: tmpdir(),
        cwd: '',
        command: ['node', '-e', '0'],
        expectedSourceDigest: 'f'.repeat(64),
        timeoutMs: 1000,
        signal: AbortSignal.timeout(1000)
      })
    ).rejects.toThrow('Docker');
  } finally {
    provider.readiness.close();
    Object.defineProperty(process, 'platform', platform);
  }
});

it('terminates a stalled Docker probe within the fixed timeout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-readiness-'));
  const originalPath = process.env.PATH;
  const owner = createLocalSandboxReadiness('image');
  try {
    await writeFile(
      join(root, 'docker'),
      `#!${process.execPath}\nprocess.on('SIGTERM',()=>{});setInterval(()=>{},1000);\n`
    );
    await chmod(join(root, 'docker'), 0o700);
    process.env.PATH = root;
    const start = Date.now();
    expect(await owner.refresh()).toMatchObject({ ready: false, code: 'docker_unavailable' });
    expect(Date.now() - start).toBeLessThan(4000);
  } finally {
    owner.close();
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
});

it('rechecks before execution and pins the inspected image without a host fallback', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-readiness-run-'));
  const originalPath = process.env.PATH;
  const owner = createLocalCodeSandbox('configured-image');
  const executable = join(root, 'docker');
  const ready = `#!${process.execPath}\nprocess.stdout.write(process.argv[2]==='image'?'${imageId}':'29.0');\n`;
  try {
    await writeFile(executable, ready);
    await chmod(executable, 0o700);
    process.env.PATH = root;
    expect(await owner.readiness.refresh()).toMatchObject({ ready: true, imageId });
    await writeFile(executable, `#!${process.execPath}\nprocess.exit(1);\n`);
    const input = {
      directory: root,
      cwd: '',
      command: ['node', '--version'],
      timeoutMs: 1000,
      signal: new AbortController().signal
    };
    await expect(owner.run(input)).rejects.toThrow('project_sandbox_unavailable');
    expect(createLocalSnapshotSandbox).not.toHaveBeenCalled();
    await writeFile(executable, ready);
    await expect(owner.run(input)).rejects.toThrow('fixture-container-boundary');
    expect(createLocalSnapshotSandbox).toHaveBeenCalledWith(
      expect.objectContaining({ image: imageId })
    );
  } finally {
    owner.readiness.close();
    process.env.PATH = originalPath;
    await rm(root, { recursive: true, force: true });
  }
});

it('projects readiness independently of the sealed binding and policy revocation', async () => {
  const { run } = await evidenceFixture();
  run.status = 'running';
  run.barrier = { active: false } as typeof run.barrier;
  let available = false,
    policy = true;
  const owner = createLocalSandboxReadiness('image', {
    execute: async (args) => {
      if (!available) throw new Error('daemon unavailable');
      return args[0] === 'image' ? imageId : '29.0';
    }
  });
  const defs: SystemCapability[] = [
    'project.process.run',
    'project.process.review',
    'workspace.files.read'
  ].map((id) => ({
    id,
    capability: id,
    title: id,
    domain: '项目',
    schema: {},
    registered: true,
    sideEffect: 'none'
  }));
  run.binding = {
    ...run.binding!,
    tools: defs.map(({ id }) => ({
      capability: id,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: []
    }))
  };
  const storage: CapabilityPermissionStorage = {
    identity: async () => ({
      accountId: 'owner',
      contexts: [
        {
          id: 'owner',
          tenantId: run.tenantId,
          name: 'scope',
          kind: 'organization',
          state: 'active',
          requiresEnterpriseAuthentication: false
        }
      ]
    }),
    settings: async () => [],
    policies: async (ids) =>
      ids.map((capability) => ({
        capability,
        tenant_id: run.tenantId,
        allow_use: policy,
        allow_delegation: true,
        allow_persistent: true
      })),
    updateSettings: vi.fn(),
    executors: async () => [],
    list: async () => [],
    getRun: async () => run
  };
  const permissions = new CapabilityPermissions(
    storage,
    () => defs.map((d) => ({ ...d, ...owner.capabilityAvailability(d.id) })),
    {
      async refresh(ids) {
        if (!ids || ids.includes('project.process.run')) await owner.refresh(true);
      }
    }
  );
  const preparation = {
    kind: 'native-tool-preparation' as const,
    runId: run.id,
    runtimeSessionId: newEntityId(),
    writerFence: 'isolated-writer',
    callId: 'tool:once',
    generation: 1,
    bindingDigest: 'a'.repeat(64)
  };
  let declared: string | undefined;
  // Isolate readiness from the declaration store while binding this one fixture receipt
  // to the run, prepared call, arguments and offered scope.
  permissions.attachApplications({
    async declare(reference, current, definition, args, offer) {
      if (
        reference !== preparation ||
        current.id !== run.id ||
        definition.id !== 'project.process.run'
      )
        throw new Error('unexpected declaration');
      declared = permissionDigest([current.id, reference.callId, definition.id, args, offer]);
      return { id: newEntityId(), capability: definition.id, destination: 'Isolated project' };
    },
    async matches(current, capability, args, offer, callId) {
      return declared === permissionDigest([current.id, callId, capability, args, offer]);
    },
    list: async () => []
  });
  const native = new NativeAgentTools({ store: new InMemoryRunStore(), permissions });
  const discovery = capabilityDiscoveryTool(native);
  await expect(
    discovery.run({ names: ['project.process.run'] }, run, undefined, {
      callId: 'discover',
      toolCatalog: defs.map((d) => ({ id: d.id, inputSchema: d.schema }))
    })
  ).rejects.toThrow('Tool unavailable: project.process.run. 无法连接 Docker');
  expect(
    await permissions.discoverable(
      run,
      defs.map((d) => d.id)
    )
  ).toEqual(new Set(['project.process.review', 'workspace.files.read']));
  expect(
    (await permissions.snapshot('owner')).capabilities.find((d) => d.id === 'project.process.run')
  ).toMatchObject({ registered: false, unavailableReason: expect.stringContaining('Docker') });
  const approve = createRunToolApprovalPolicyCore(
    { getRun: async () => run, revalidateSessionRun: async () => ({ ok: true }) } as never,
    { waiver: async () => null },
    permissions,
    undefined,
    permissionControl
  );
  const input = {
    runId: run.id,
    preparation,
    tenantId: run.tenantId,
    capabilityId: 'project.process.run',
    toolName: 'project.process.run',
    arguments: {},
    sideEffect: 'none' as const,
    signal: new AbortController().signal
  };
  expect(await approve(input)).toMatchObject({
    kind: 'deny',
    reason: expect.stringContaining('capability_unavailable')
  });
  await expect(permissions.assertCall(run, 'project.process.run', {}, 'once')).rejects.toThrow(
    'capability_unavailable'
  );
  available = true;
  expect(
    await permissions.discoverable(
      run,
      defs.map((d) => d.id)
    )
  ).toContain('project.process.run');
  const { preparation: _preparation, ...unprepared } = input;
  expect(await approve(unprepared)).toMatchObject({
    kind: 'deny',
    reason: 'application_call_declaration_required',
    info: {
      name: 'CapabilityPolicyError',
      code: 'APPLICATION_CALL_DECLARATION_REQUIRED',
      denialBoundary: expect.any(String)
    }
  });
  // The sealed binding authorizes the tool; readiness alone withholds it.
  expect(await approve(input)).toMatchObject({
    kind: 'ask',
    approvalReason: 'operation-confirmation'
  });
  await expect(
    permissions.assertCall(run, 'project.process.run', {}, 'once')
  ).resolves.toMatchObject({ capability: 'project.process.run' });
  available = false;
  await owner.refresh(true);
  await expect(permissions.assertCall(run, 'project.process.run', {}, 'once')).rejects.toThrow(
    'capability_unavailable'
  );
  available = true;
  await expect(permissions.assertCall(run, 'project.process.run', {}, 'different')).rejects.toThrow(
    'application_call_declaration_required'
  );
  await expect(
    permissions.assertCall(run, 'project.process.run', {}, 'once')
  ).resolves.toMatchObject({ capability: 'project.process.run' });
  policy = false;
  await expect(permissions.assertCall(run, 'project.process.run', {}, 'once')).rejects.toThrow(
    'capability_permission_denied'
  );
  owner.close();
  await native.close();
});
