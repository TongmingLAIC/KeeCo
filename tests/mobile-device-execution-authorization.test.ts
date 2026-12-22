import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { CapabilityPermissions } from '../packages/execution-plane/src/capability-permissions-core.js';
import { SqliteCapabilityPermissionStorage } from '../packages/execution-plane/src/capability-permissions-sqlite.js';
import { SqliteApplicationPermissionDeclarations } from '../packages/execution-plane/src/application-permission-declarations.js';
import { applicationDomain } from '../packages/execution-plane/src/application-permission-port.js';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import {
  InMemoryInteractionStore,
  ResourceManager,
  LeaseManager
} from '@keeco/interaction-runtime';
import type { RunRecord } from '@keeco/agent-runtime/portable';
import { DeterministicProvider } from './interaction/helpers/deterministic.js';
import { createDeviceExecutionAuthorizer } from '../apps/mobile/host/device-execution-authorization.js';
import type { DeviceExecutionRequest } from '../apps/mobile/src/trusted-device-execution.js';
import { DeviceExecutionProvider } from '../apps/mobile/host/device-execution-provider.js';

it('maps only the read-only query to Android and never inherits desktop controls', () => {
  expect(applicationDomain('computer.query')).toBe('computer');
  for (const name of ['computer.open', 'computer.observe', 'computer.act', 'computer.close'])
    expect(applicationDomain(name)).toBeUndefined();
  expect(applicationDomain('computer.shell')).toBeUndefined();
  expect(applicationDomain('agenda.events.read')).toBe('agenda');
});

it('re-reads the original resource, owner and lease fences after queueing and before publication', async () => {
  const store = new InMemoryInteractionStore(),
    ownerId = newEntityId(),
    runId = newEntityId();
  const resource = await new ResourceManager({
    store,
    provider: new DeterministicProvider()
  }).provision({
    ownerSubjectId: ownerId,
    scope: { tenantId: 'isolated', workspaceId: 'personal' },
    exclusivityKey: null,
    spec: {
      resourceId: newEntityId(),
      kind: 'computer',
      providerId: 'android-device',
      providerVersion: '1.0.0',
      nodeId: newEntityId(),
      launchMode: 'attach',
      attachEndpointRef: 'test-display'
    }
  });
  if (resource.status !== 'ready') throw new Error('fixture provisioning failed');
  const leases = new LeaseManager({ store });
  const acquired = await leases.acquire({
    resourceId: resource.resource.id,
    holder: { kind: 'run', runId },
    ttlMs: 60000
  });
  if ('refused' in acquired) throw new Error('fixture lease failed');
  const run = {
    id: runId,
    tenantId: 'isolated',
    workspaceId: 'personal',
    input: { principal: { localOwnerAuthentication: { ownerId } } }
  } as RunRecord;
  let valid = true,
    grant = true,
    checked = 0;
  const authorization = createDeviceExecutionAuthorizer({
    store,
    runs: { getRun: async () => run, revalidateSessionRun: async () => ({ ok: valid }) },
    resolveCall: async () => ({
      runId,
      callId: 'tool:observation',
      arguments: { modes: ['image'] }
    }),
    // Tests the delegation boundary, not model behavior. Actual permission storage is exercised above.
    permissions: {
      assertApplicationCall: async () => {
        checked++;
        if (!grant) throw new Error('grant_revoked');
        return {} as never;
      }
    }
  });
  const request: DeviceExecutionRequest = {
    operation: 'observe',
    incarnation: 'test-host',
    binding: resource.binding,
    request: { modes: ['image'] },
    envelope: {
      invocationId: newEntityId(),
      operationId: newEntityId(),
      subjectId: ownerId,
      runId,
      binding: resource.binding,
      leaseId: acquired.id,
      fence: 0,
      argsDigest: 'a'.repeat(64),
      policyRevision: 'test',
      grantRef: 'test',
      deadline: new Date(Date.now() + 5000).toISOString()
    }
  };
  await authorization(request, 'node-execute');
  expect(checked).toBe(1);
  grant = false;
  await expect(authorization(request, 'publish')).rejects.toThrow('grant_revoked');
  grant = true;
  valid = false;
  await expect(authorization(request, 'node-execute')).rejects.toThrow('authority_required');
  valid = true;
  await expect(
    authorization({ ...request, envelope: { ...request.envelope, fence: 1 } }, 'node-execute')
  ).rejects.toThrow('lease_stale');
  await expect(
    authorization(
      { ...request, envelope: { ...request.envelope, subjectId: newEntityId() } },
      'node-execute'
    )
  ).rejects.toThrow('lease_stale');
  await expect(
    authorization({ ...request, binding: { ...request.binding, generation: 2 } }, 'node-execute')
  ).rejects.toThrow('binding_stale');
  await leases.revoke({ leaseId: acquired.id, reason: 'revoked_while_queued' });
  await expect(authorization(request, 'node-execute')).rejects.toThrow('lease_stale');
});

it('requires the real application authority and refuses an undeclared run even with an installed mapping', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-device-authority-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  try {
    const owner = await ensureTestLocalOwner(db);
    const runs = await SqliteRunStore.open(db);
    const storage = await SqliteCapabilityPermissionStorage.open(db, runs);
    const permissions = new CapabilityPermissions(storage);
    const run = { id: newEntityId() } as never;
    await expect(
      permissions.assertApplicationCall(run, 'computer.act', {}, 'tool:device')
    ).rejects.toThrow('application_policy_unavailable');
    const itemId = newEntityId();
    const declarations = await SqliteApplicationPermissionDeclarations.open(
      db,
      runs,
      async () => null,
      { ownerId: owner.ownerId, itemId, domain: 'computer' }
    );
    permissions.attachApplications(declarations);
    expect(permissions.applicationPolicyKey('computer.query')).toBe(`application:${itemId}`);
    expect(permissions.applicationPolicyKey('computer.observe')).toBeUndefined();
    expect(declarations.policyFor(newEntityId(), itemId)).toBeNull();
    expect(declarations.policyFor(owner.ownerId, itemId)?.capabilities).toEqual(['computer.query']);
    await expect(
      permissions.assertApplicationCall(
        run,
        'computer.query',
        { kind: 'system-info' },
        'tool:device'
      )
    ).rejects.toThrow('permission_request_stale');
    await expect(
      permissions.assertApplicationCall(run, 'computer.act', {}, 'tool:device')
    ).rejects.toThrow('application_policy_unavailable');
    await expect(
      permissions.assertApplicationCall(run, 'computer.shell', {}, 'tool:device')
    ).rejects.toThrow('application_policy_unavailable');
  } finally {
    await db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('hands the original activation to native open and uses it to confirm disposal', async () => {
  const store = new InMemoryInteractionStore(),
    ownerId = newEntityId(),
    runId = newEntityId();
  const run = {
    id: runId,
    tenantId: 'isolated',
    workspaceId: 'personal',
    input: { principal: { localOwnerAuthentication: { ownerId } } }
  } as RunRecord;
  const calls: DeviceExecutionRequest[] = [];
  let sink = (_raw: string) => {},
    sequence = 0;
  const authorize = createDeviceExecutionAuthorizer({
    store,
    runs: { getRun: async () => run, revalidateSessionRun: async () => ({ ok: true }) },
    permissions: { assertApplicationCall: async () => ({}) as never },
    resolveCall: async () => ({ runId, callId: 'tool:open', arguments: {} })
  });
  const provider = new DeviceExecutionProvider({
    authorize,
    attachEndpointRef: 'test-display',
    facility: {
      describe: () =>
        JSON.stringify({
          abi: 1,
          incarnation: 'test-host',
          backend: 'shizuku-shell',
          capabilities: {
            protocolVersion: { major: 1, minor: 0 },
            providerId: 'android-device',
            providerVersion: '1.0.0',
            surfaceKinds: ['mobile-screen'],
            observationModes: ['image'],
            actions: ['activate'],
            executionModes: ['foreground'],
            backgroundActions: [],
            viewTransports: ['native-frame'],
            fileTransfer: { upload: false, download: false },
            inputModalities: ['touch'],
            platform: { os: 'android', arch: 'arm64' },
            permissionStates: [],
            available: true
          }
        }),
      subscribe: (listener) => {
        sink = listener;
        return () => {};
      },
      cancel: () => {},
      submit: (raw) => {
        const request = JSON.parse(raw);
        calls.push(request);
        const handle = ++sequence;
        queueMicrotask(() =>
          sink(
            JSON.stringify({
              kind: 'result',
              incarnation: 'test-host',
              handle,
              value:
                request.operation === 'open'
                  ? { binding: request.binding, handleRef: 'native-display' }
                  : {
                      resourceId: request.binding.resourceId,
                      activationId: request.binding.activationId,
                      reason: request.reason,
                      cleanedUp: true,
                      leftovers: []
                    }
            })
          )
        );
        return handle;
      }
    }
  });
  const result = await new ResourceManager({ store, provider }).provision({
    ownerSubjectId: ownerId,
    scope: { tenantId: 'isolated', workspaceId: 'personal' },
    exclusivityKey: null,
    spec: {
      resourceId: newEntityId(),
      kind: 'computer',
      providerId: 'android-device',
      providerVersion: '1.0.0',
      nodeId: newEntityId(),
      launchMode: 'attach',
      attachEndpointRef: 'test-display'
    }
  });
  expect(result.status).toBe('ready');
  expect(await provider.dispose()).toEqual({ disposed: 1, leftovers: 0 });
  expect(calls.map((call) => call.operation)).toEqual(['open', 'close']);
  if (result.status === 'ready') expect(calls[0]).toMatchObject({ binding: result.binding });
});
