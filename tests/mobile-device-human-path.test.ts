import { Context } from '@keeco/cordis';
import { openComposition, mobileProfile } from '@keeco/plugins/composition/portable';
import { openTrustedPluginRegistry } from '../apps/mobile/host/trusted-plugin-registry.js';
// Real isolated SQLite owners, installation/declarations/policies and resource leases.
// The native protocol fixture is NOT Binder, device, model or performance validation.
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { CapabilityPermissions } from '../packages/execution-plane/src/capability-permissions-core.js';
import { SqliteCapabilityPermissionStorage } from '../packages/execution-plane/src/capability-permissions-sqlite.js';
import { SystemCapabilityCatalog } from '../packages/execution-plane/src/system-capability-catalog.js';
import { openTrustedDeviceExecution } from '../apps/mobile/host/trusted-device-execution-entries.js';
import { openTrustedDevicePlugin } from '../apps/mobile/host/trusted-device-plugin.js';
import {
  deviceExecutionRequestSchema,
  type DeviceExecutionRequest
} from '../apps/mobile/src/trusted-device-execution.js';

async function fixture(readOnly = false, initiallyReady = true) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-device-human-'));
  const db = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  const local = await ensureTestLocalOwner(db);
  let owner = {
    ...local,
    accountLinks: [],
    scope: { userId: local.userId, tenantId: local.tenantId, status: 'active' as const }
  };
  const runs = await SqliteRunStore.open(db);
  const catalog = new SystemCapabilityCatalog();
  const permissions = new CapabilityPermissions(
    await SqliteCapabilityPermissionStorage.open(db, runs),
    catalog.list
  );
  const composition = openComposition(new Context(), mobileProfile);
  const plugins = await openTrustedPluginRegistry({
    platform: 'android',
    driver: db,
    runs,
    permissions,
    resolve: async () => owner,
    composition
  });
  let reopenedComposition: ReturnType<typeof openComposition> | undefined;
  let sink = (_raw: string) => {},
    sequence = 0,
    incarnation = 'protocol-fixture-1';
  const requests: DeviceExecutionRequest[] = [];
  const queryRequests: unknown[] = [];
  let osReady = initiallyReady;
  const controls: string[] = [];
  let corruptOpen = false;
  let beforeReply: (() => Promise<void>) | undefined;
  const options: Parameters<typeof openTrustedDeviceExecution>[0] = {
    // Only the mobile driver's actual contract. No Node AsyncLocalStorage/commit helpers.
    driver: {
      path: db.path,
      beforeClose: db.beforeClose.bind(db),
      query: db.query.bind(db),
      transaction: db.transaction.bind(db),
      transact: db.transact.bind(db),
      coordinate: db.coordinate.bind(db),
      tryCoordinate: db.tryCoordinate.bind(db),
      migrate: db.migrate.bind(db),
      close: async () => {}
    },
    plugins,
    resolve: async () => owner,
    active: () => true,
    randomToken: () => randomBytes(32).toString('base64url'),
    validateObservation: async () => {},
    registerDeviceCapabilities: (definitions) => catalog.register(definitions),
    facility: {
      describe: () =>
        JSON.stringify({
          abi: 1,
          backend: 'shizuku-shell',
          readQueries: readOnly && osReady,
          incarnation,
          capabilities: {
            protocolVersion: { major: 1, minor: 0 },
            providerId: 'android-device',
            providerVersion: '1.0.0',
            surfaceKinds: ['mobile-screen'],
            observationModes: ['image'],
            actions: [],
            executionModes: ['foreground'],
            backgroundActions: [],
            viewTransports: ['native-frame'],
            fileTransfer: { upload: false, download: false },
            inputModalities: ['touch'],
            platform: { os: 'android', arch: 'arm64' },
            permissionStates: [],
            available: !readOnly
          }
        }),
      control: (operation) => {
        controls.push(operation);
        if (operation === 'request-permission') osReady = true;
        return JSON.stringify({
          state: osReady ? 'ready' : 'revoked',
          incarnation,
          readQueries: osReady,
          stopConfirmed: false
        });
      },
      subscribe: (listener) => {
        sink = listener;
        return () => {};
      },
      cancel: () => {},
      submit: (raw) => {
        if (JSON.parse(raw).operation === 'query') {
          const request = JSON.parse(raw);
          queryRequests.push(request);
          const handle = ++sequence;
          queueMicrotask(async () => {
            await beforeReply?.();
            sink(
              JSON.stringify({
                kind: 'result',
                handle,
                incarnation: request.incarnation,
                value:
                  request.query.kind === 'system-info'
                    ? { kind: 'system-info', sdk: 36, release: '16', securityPatch: '2026-10-01' }
                    : {
                        kind: 'package-info',
                        packages: request.query.packages.map((packageName: string) => ({
                          packageName,
                          found: false
                        }))
                      }
              })
            );
          });
          return handle;
        }
        const request = deviceExecutionRequestSchema.parse(JSON.parse(raw));
        requests.push(request);
        const handle = ++sequence;
        queueMicrotask(async () => {
          await beforeReply?.();
          let value: unknown;
          if (request.operation === 'open')
            value = { binding: corruptOpen ? {} : request.binding, handleRef: 'primary' };
          else if (request.operation === 'close')
            value = {
              resourceId: request.binding.resourceId,
              activationId: request.binding.activationId,
              reason: request.reason,
              cleanedUp: true,
              leftovers: []
            };
          else if (request.operation === 'human-observe')
            value = {
              observationId: newEntityId(),
              resourceId: request.binding.resourceId,
              activationId: request.binding.activationId,
              generation: request.binding.generation,
              capturedAt: new Date().toISOString(),
              revision: 1,
              targetRef: 'screen',
              truncated: false,
              parts: [
                {
                  mode: 'image',
                  attachmentRef: newEntityId(),
                  frameRef: 'frame-1',
                  mimeType: 'image/png',
                  byteSize: 100,
                  widthPx: 100,
                  heightPx: 100,
                  transform: {
                    transformRevision: 1,
                    origin: { x: 0, y: 0 },
                    scale: 1,
                    rotation: '0',
                    capturedWidthPx: 100,
                    capturedHeightPx: 100,
                    logicalWidth: 100,
                    logicalHeight: 100
                  }
                }
              ]
            };
          sink(JSON.stringify({ kind: 'result', incarnation, handle, value }));
        });
        return handle;
      }
    }
  };
  const host = await openTrustedDeviceExecution(options);
  return {
    host,
    db,
    owner,
    permissions,
    requests,
    queryRequests,
    controls,
    revokeOs: () => {
      osReady = false;
    },
    corruptOpen: () => {
      corruptOpen = true;
    },
    catalog,
    disableDevicePlugin: async () => {
      const scope = await host.plugin.current();
      await host.plugin.service.disable(
        { tenantId: owner.scope.tenantId, subjectId: owner.scope.userId, subjectKind: 'user' },
        scope.installationId,
        scope.controlRevision
      );
    },
    reopenPlugin: async () => {
      await host.close();
      await composition.dispose();
      reopenedComposition = openComposition(new Context(), mobileProfile);
      const permissions = new CapabilityPermissions(
        await SqliteCapabilityPermissionStorage.open(db, runs),
        catalog.list
      );
      const plugins = await openTrustedPluginRegistry({
        platform: 'android',
        driver: db,
        runs,
        permissions,
        resolve: async () => owner,
        composition: reopenedComposition
      });
      return openTrustedDevicePlugin({
        plugins,
        facility: options.facility,
        registerDeviceCapabilities: options.registerDeviceCapabilities,
        active: options.active
      });
    },
    call: (name: string, args: unknown = null) =>
      host.entries.get(`device.execution.${name}`)!(args),
    beforeReply: (f: () => Promise<void>) => {
      beforeReply = f;
    },
    restart: () => {
      incarnation = 'protocol-fixture-2';
    },
    changeOwner: () => {
      owner = { ...owner, ownerId: newEntityId() };
    },
    async close() {
      beforeReply = undefined;
      await host.close();
      await composition.dispose();
      await reopenedComposition?.dispose();
      await db.close();
      await rm(root, { recursive: true, force: true });
    }
  };
}

it('allows the native observation fixture without publishing device input or creating a Run', async () => {
  const f = await fixture();
  try {
    const opened = (await f.call('open', { appRef: 'org.example.test' })) as { resourceId: string };
    expect(opened.resourceId).toBeTruthy();
    const observation = (await f.call('observe', {
      resourceId: opened.resourceId,
      request: { modes: ['image'] }
    })) as { observationId: string };
    expect(observation.observationId).toBeTruthy();
    expect(f.host.entries.has('device.execution.act')).toBe(false);
    await expect(f.host.plugin.current('computer.act')).rejects.toThrow('plugin_host_unavailable');
    expect((await f.db.query('SELECT id FROM agent_runs')).rows).toHaveLength(0);
    expect((await f.db.query('SELECT id FROM plugin_installations')).rows).toHaveLength(1);
    expect(f.requests.find((r) => r.operation === 'human-observe')).not.toHaveProperty(
      'envelope.runId'
    );
    expect(await f.call('close', { resourceId: opened.resourceId })).toMatchObject({
      status: 'closed'
    });
  } finally {
    await f.close();
  }
});

it('withholds the observation after the device plugin stops and still closes its resource', async () => {
  const f = await fixture();
  try {
    const opened = (await f.call('open', { appRef: 'org.example.test' })) as { resourceId: string };
    f.beforeReply(f.disableDevicePlugin);
    await expect(
      f.call('observe', { resourceId: opened.resourceId, request: { modes: ['image'] } })
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(f.requests.filter((r) => r.operation === 'human-observe')).toHaveLength(1);
    f.beforeReply(async () => {});
    expect(await f.call('close', { resourceId: opened.resourceId })).toMatchObject({
      status: 'closed'
    });
  } finally {
    await f.close();
  }
});

it('rejects injected authority fields, native restarts and changed owners', async () => {
  const f = await fixture();
  try {
    await expect(
      f.call('open', { appRef: 'org.example.test', runId: newEntityId() })
    ).rejects.toThrow();
    await f.call('open', { appRef: 'org.example.test' });
    f.restart();
    expect(await f.call('describe')).toMatchObject({ available: false });
    f.changeOwner();
    await expect(f.call('open', { appRef: 'org.example.test' })).rejects.toThrow(
      'authority_changed'
    );
  } finally {
    await f.close();
  }
});

it('binds mobile application declarations to the real native-call writer and installed revision', async () => {
  const f = await fixture(true);
  try {
    await f.call('describe');
    const { openSqliteAuthorityCeilingSource } = await import('@keeco/identity');
    const { buildExecutionBinding } = await import('@keeco/agent-runtime');
    const { localRunLedger } = await import('../apps/api/src/local-run-ledger.js');
    const proof = await (
      await openSqliteAuthorityCeilingSource(f.db)
    ).ceiling({
      subject: { kind: 'local-owner', ownerId: f.owner.ownerId },
      workspaceId: 'personal'
    });
    if (!proof.ok) throw new Error('proof unavailable');
    const principal = {
      tenantId: f.owner.tenantId,
      workspaceId: 'personal',
      subject: { kind: 'user' as const, id: f.owner.userId },
      source: 'trusted-local' as const,
      delegatedBy: null,
      localOwnerAuthentication: proof.facts.localOwnerAuthentication!
    };
    const budget = { maxCalls: 10, maxAttemptsPerCall: 1, runDeadlineMs: 60_000 };
    const capability = 'computer.query';
    const binding = buildExecutionBinding({
      principal,
      agent: null,
      model: null,
      skills: [],
      budget,
      tools: [{ capability, capabilityVersion: '1.0.0', plugin: null, operations: [] }],
      targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
      compilerVersion: 'execution-binding-compiler/v1'
    });
    const runs = await SqliteRunStore.open(f.db),
      runId = newEntityId();
    await runs.submitRun({
      runId,
      taskId: newEntityId(),
      tenantId: f.owner.tenantId,
      workspaceId: 'personal',
      authority: 'isolated',
      idempotencyKey: runId,
      idempotencyDigest: runId,
      prompt: '',
      tools: [capability],
      budget,
      binding,
      principal,
      history: null,
      executionKind: 'harness',
      approvalMode: 'full_access',
      now: new Date()
    });
    const ledger = localRunLedger(f.db),
      runtimeSessionId = newEntityId();
    expect(
      (
        await ledger.claimQueuedRun({
          runId,
          runtimeSessionId,
          tenantId: f.owner.tenantId,
          workspaceId: 'personal',
          conversationId: newEntityId(),
          publicationId: 'isolated',
          generationId: 'isolated',
          createdAt: new Date().toISOString()
        })
      ).claimed
    ).toBe(true);
    const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
    const run = (await runs.getRun(runId))!;
    const reference = {
      kind: 'native-tool-preparation' as const,
      runId,
      runtimeSessionId,
      writerFence: ownership.writerFence,
      callId: 'tool:device-query',
      generation: run.leaseGeneration,
      bindingDigest: binding.closureDigest
    };
    const definition = f.catalog.list().find((entry) => entry.id === capability)!;
    const args = { kind: 'package-info', packages: ['org.example.test'] },
      offer = (await f.permissions.offer(run, capability, args))!;
    const declarations = f.host.plugin.declarations;
    await expect(
      declarations.declare({ ...reference, writerFence: 'wrong' }, run, definition, args, offer)
    ).rejects.toThrow();
    await declarations.declare(reference, run, definition, args, offer);
    expect(await declarations.matches(run, capability, args, offer, reference.callId)).toBe(true);
    expect(
      await declarations.matches(
        run,
        capability,
        { kind: 'package-info', packages: ['org.other.app'] },
        offer,
        reference.callId
      )
    ).toBe(false);
    const scope = await f.host.plugin.current();
    const actor = {
      tenantId: f.owner.scope.tenantId,
      subjectId: f.owner.scope.userId,
      subjectKind: 'user' as const
    };
    await f.host.plugin.service.disable(actor, scope.installationId, scope.controlRevision);
    await expect(f.host.plugin.current()).rejects.toThrow();
    await expect(
      declarations.matches(run, capability, args, offer, reference.callId)
    ).rejects.toThrow();
  } finally {
    await f.close();
  }
});

it('refuses a second physical display open before any native side effect', async () => {
  const f = await fixture();
  try {
    await f.call('open', { appRef: 'org.example.first' });
    await expect(f.call('open', { appRef: 'org.example.second' })).rejects.toThrow();
    expect(f.requests.filter((request) => request.operation === 'open')).toHaveLength(1);
  } finally {
    await f.close();
  }
});

it('restores the same Bundle contribution through actual host recreation', async () => {
  const f = await fixture();
  try {
    await f.call('describe');
    const expected = await f.host.plugin.current();
    const reopened = await f.reopenPlugin();
    expect(await reopened.current()).toEqual(expected);
  } finally {
    await f.close();
  }
});

it('revalidates after suspension and requires a new explicit operation on resume', async () => {
  const f = await fixture();
  try {
    const first = (await f.call('open', { appRef: 'org.example.test' })) as { resourceId: string };
    await f.host.suspend();
    expect(f.requests.at(-1)?.operation).toBe('close');
    await f.host.resume();
    expect(f.requests.filter((request) => request.operation === 'open')).toHaveLength(1);
    const next = (await f.call('open', { appRef: 'org.example.test' })) as { resourceId: string };
    expect(next.resourceId).not.toBe(first.resourceId);
  } finally {
    await f.close();
  }
});

it('admits direct device intent through the shared mobile bridge contract but rejects forged authority', async () => {
  const { validateMobileNativeOperationPayload } =
    await import('../packages/contracts/src/mobile-native-bridge.js');
  expect(
    validateMobileNativeOperationPayload('device.execution.open', { appRef: 'org.example.test' })
  ).toMatchObject({ ok: true });
  expect(
    validateMobileNativeOperationPayload('device.execution.open', {
      appRef: 'org.example.test',
      ownerId: newEntityId()
    })
  ).toMatchObject({ ok: false });
});

it('returns a transport-safe quarantine result when native open evidence is invalid', async () => {
  const f = await fixture();
  try {
    f.corruptOpen();
    const result = await f.call('open', { appRef: 'org.example.test' });
    expect(result).toMatchObject({ status: 'quarantined' });
    expect(() => JSON.stringify(result)).not.toThrow();
    expect(result).not.toHaveProperty('resource');
  } finally {
    await f.close();
  }
});

it('allows the enabled device plugin to query without screen access or a Run, then honors a stop', async () => {
  const f = await fixture(true);
  try {
    expect(await f.call('query', { kind: 'system-info' })).toMatchObject({
      kind: 'system-info',
      sdk: 36
    });
    expect(
      await f.call('query', { kind: 'package-info', packages: ['org.example.app'] })
    ).toMatchObject({ packages: [{ packageName: 'org.example.app', found: false }] });
    await expect(f.call('open', { appRef: 'org.example.app' })).rejects.toThrow();
    expect(f.requests).toHaveLength(0);
    expect((await f.db.query('SELECT count(*) AS n FROM agent_runs')).rows[0]?.n).toBe(0);
    await f.disableDevicePlugin();
    await expect(f.call('query', { kind: 'system-info' })).rejects.toMatchObject({
      code: 'conflict'
    });
    expect(f.queryRequests).toHaveLength(2);
    expect(await f.call('disconnect', {})).toMatchObject({ stopConfirmed: false });
  } finally {
    await f.close();
  }
});

it.each(['plugin', 'os', 'binder', 'owner'] as const)(
  'suppresses a query result after %s authority changes',
  async (change) => {
    const f = await fixture(true);
    try {
      f.beforeReply(async () => {
        if (change === 'plugin') await f.disableDevicePlugin();
        if (change === 'os') f.revokeOs();
        if (change === 'binder') f.restart();
        if (change === 'owner') f.changeOwner();
      });
      await expect(f.call('query', { kind: 'system-info' })).rejects.toThrow();
      expect(f.queryRequests).toHaveLength(1);
    } finally {
      await f.close();
    }
  }
);

it('rejects unknown Bundle capabilities and preserves an explicit stop on recreation', async () => {
  const f = await fixture(true);
  try {
    await expect(f.host.plugin.current('computer.unknown')).rejects.toThrow();
    const scope = await f.host.plugin.current('computer.query');
    await f.host.plugin.service.disable(
      { tenantId: f.owner.scope.tenantId, subjectId: f.owner.scope.userId, subjectKind: 'user' },
      scope.installationId,
      scope.controlRevision
    );
    const reopened = await f.reopenPlugin();
    await expect(reopened.current('computer.query')).rejects.toThrow();
    expect(f.queryRequests).toHaveLength(0);
  } finally {
    await f.close();
  }
});

it('mounts setup before native authorization, then blocks a reconnect on a stopped installation', async () => {
  const f = await fixture(true, false);
  try {
    expect(await f.call('status')).toMatchObject({ readQueries: false });
    expect(f.catalog.list().map(({ id }) => id)).toEqual(['computer.query']);
    await expect(f.call('query', { kind: 'system-info' })).rejects.toThrow();
    expect(await f.call('permission.request')).toMatchObject({ readQueries: true });
    expect(await f.call('query', { kind: 'system-info' })).toMatchObject({ sdk: 36 });
    await f.disableDevicePlugin();
    expect(f.controls).toContain('disconnect');
    expect(f.catalog.list()).toEqual([]);
    await expect(f.call('permission.request')).rejects.toMatchObject({ code: 'conflict' });
    expect(f.controls.filter((op) => op === 'request-permission')).toHaveLength(1);
  } finally {
    await f.close();
  }
});
