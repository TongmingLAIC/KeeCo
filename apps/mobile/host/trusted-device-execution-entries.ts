import { DeviceQueryClient } from './device-query-client.js';
import { DeviceWindowRenewal } from './device-window-renewal.js';
import { mobileDeviceExecutionPayloads } from '@keeco/contracts/mobile-device-execution';
import { permissionDigest } from '@keeco/plugin-permissions';
import { newEntityId } from '@keeco/ids';
import { sha256Hex } from '@keeco/contracts/sha256';
import type { Observation } from '@keeco/interaction-contracts';
import {
  ResourceManager,
  LeaseManager,
  activationBinding,
  openSqliteInteractionStore
} from '@keeco/interaction-runtime/portable';
import { ControlChannel } from '@keeco/interaction-view/control';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { TrustedLocalOwnerView } from './trusted-entries.js';
import type { TrustedEntryHandler } from './trusted-engine-core.js';
import { DeviceExecutionProvider } from './device-execution-provider.js';
import { deviceFrameStream, type DeviceFrame } from './device-execution-media.js';
import { openTrustedDevicePlugin } from './trusted-device-plugin.js';
import {
  type DeviceExecutionRequest,
  type HumanDeviceEnvelope
} from '../src/trusted-device-execution.js';

const resourceInput = mobileDeviceExecutionPayloads['device.execution.close'];
const openInput = mobileDeviceExecutionPayloads['device.execution.open'];
const observeInput = mobileDeviceExecutionPayloads['device.execution.observe'];
/** Trusted ABI entries: caller supplies intent, never owner/run/fence/grant fields. */
export async function openTrustedDeviceExecution(
  input: Parameters<typeof openTrustedDevicePlugin>[0] & {
    driver: SqliteDriverPort;
    resolve: () => Promise<TrustedLocalOwnerView | null>;
    randomToken: () => string;
    validateObservation: (owner: TrustedLocalOwnerView, observation: Observation) => Promise<void>;
    publishFrame?: (
      owner: TrustedLocalOwnerView,
      frame: DeviceFrame,
      source: AsyncIterable<Uint8Array>,
      authorize: () => Promise<void>
    ) => Promise<string>;
  }
) {
  const plugin = await openTrustedDevicePlugin(input);
  const queries = new DeviceQueryClient(input.facility);
  const store = await openSqliteInteractionStore(input.driver);
  const leases = new LeaseManager({ store });
  let stopped = false;
  let suspended = false;
  let abort = new AbortController();
  const calls = new Map<
    string,
    {
      owner: TrustedLocalOwnerView;
      scope: string;
      digest?: string;
      token?: string | undefined;
    }
  >();
  const controllers = new Map<string, string>();
  const windows = new Map<string, DeviceWindowRenewal>();
  const endpoint = 'keeco-device-primary-display';
  const actor = async () => {
    if (stopped || suspended || !input.active()) throw new Error('device_execution_closed');
    const owner = await input.resolve();
    if (!owner) throw new Error('local_owner_required');
    return owner;
  };
  async function checkCall(request: DeviceExecutionRequest) {
    const binding =
      request.operation === 'act' || request.operation === 'human-act'
        ? request.envelope.binding
        : request.binding;
    const resource = await store.getResource(binding.resourceId);
    const activation = await store.currentActivation(binding.resourceId);
    if (
      !resource ||
      !activation ||
      permissionDigest(activationBinding(resource, activation)) !== permissionDigest(binding)
    )
      throw new Error('device_binding_stale');
    // Cleanup only: grant revocation must never prevent relinquishing control.
    if (request.operation === 'close') return;
    const call = calls.get(resource.id);
    const owner = await actor();
    if (
      !call ||
      owner.ownerId !== call.owner.ownerId ||
      resource.ownerSubjectId !== owner.ownerId ||
      resource.scope.tenantId !== owner.scope.tenantId
    )
      throw new Error('device_human_authority_required');
    if (JSON.stringify(await plugin.screen()) !== call.scope)
      throw new Error('device_plugin_authority_changed');
    if (request.operation === 'open') {
      if (
        resource.status !== 'provisioning' ||
        permissionDigest(resource.launchSpec) !== permissionDigest(request.spec)
      )
        throw new Error('device_launch_scope_mismatch');
      return;
    }
    if (request.operation !== 'human-observe') throw new Error('device_human_authority_required');
    const envelope = request.envelope;
    const controlled = call.token ? await control.authorize(call.token) : null;
    if (
      !controlled ||
      'refused' in controlled ||
      resource.quiescentPending ||
      envelope.subjectId !== owner.ownerId ||
      envelope.leaseId !== controlled.token.leaseId ||
      envelope.fence !== controlled.token.fence ||
      Date.parse(envelope.deadline) <= Date.now() ||
      envelope.argsDigest !== call.digest ||
      envelope.argsDigest !== sha256Hex(JSON.stringify(request.request))
    )
      throw new Error('device_lease_stale');
  }
  const createProvider = () =>
    new DeviceExecutionProvider({
      facility: input.facility,
      attachEndpointRef: endpoint,
      authorize: checkCall,
      importFrame: async (_request, frame, authorize) => {
        const call = calls.get(frame.binding.resourceId);
        const facility = input.facility;
        if (!call || !input.publishFrame || !facility.readFrame || !facility.releaseFrame)
          throw new Error('device_frame_unavailable');
        return input.publishFrame(
          call.owner,
          frame,
          deviceFrameStream(
            {
              readFrame: (handle, offset) => facility.readFrame!(handle, offset),
              releaseFrame: (handle) => facility.releaseFrame!(handle)
            },
            frame,
            authorize
          ),
          authorize
        );
      }
    });
  let provider = createProvider();
  let resources = new ResourceManager({ store, provider });
  const control = new ControlChannel(
    store,
    {
      execute: async () => {
        throw new Error('device_action_unsupported');
      }
    },
    { currentTransformRevision: () => null },
    () => new Date(),
    input.randomToken
  );
  async function humanEnvelope(resourceId: string, args: unknown): Promise<HumanDeviceEnvelope> {
    const call = calls.get(resourceId)!;
    const token = await control.authorize(call.token!);
    if ('refused' in token) throw new Error(token.refused.code);
    const resource = (await store.getResource(resourceId))!;
    const activation = (await store.currentActivation(resourceId))!;
    const digest = sha256Hex(JSON.stringify(args));
    call.digest = digest;
    return {
      actor: 'human',
      subjectId: call.owner.ownerId,
      invocationId: newEntityId(),
      operationId: newEntityId(),
      binding: activationBinding(resource, activation),
      leaseId: token.token.leaseId,
      fence: token.token.fence,
      argsDigest: digest,
      policyRevision: sha256Hex(call.scope),
      grantRef: 'trusted-human-intent',
      deadline: new Date(Date.now() + 10_000).toISOString()
    };
  }
  let busy = false;
  async function execute<T>(
    operation: 'open' | 'observe',
    resourceId: string,
    task: (owner: TrustedLocalOwnerView) => Promise<T>
  ) {
    // One physical display, no hidden backlog of stale gestures. Caller can retry after observing again.
    if (busy) throw new Error('device_execution_busy');
    busy = true;
    try {
      const owner = await actor();
      const scope = JSON.stringify(await plugin.screen());
      if (operation !== 'open') {
        const resource = await store.getResource(resourceId);
        if (
          !resource ||
          resource.ownerSubjectId !== owner.ownerId ||
          resource.scope.tenantId !== owner.scope.tenantId
        )
          throw new Error('device_resource_unavailable');
      }
      calls.set(resourceId, {
        owner,
        scope,
        token: controllers.get(resourceId)
      });
      return await task(owner);
    } finally {
      calls.delete(resourceId);
      busy = false;
    }
  }
  const entries = new Map<string, TrustedEntryHandler>([
    [
      'device.execution.status',
      async (raw) => {
        mobileDeviceExecutionPayloads['device.execution.status'].parse(raw ?? {});
        await actor();
        await plugin.setup();
        return queries.control('status');
      }
    ],
    [
      'device.execution.permission.request',
      async (raw) => {
        mobileDeviceExecutionPayloads['device.execution.permission.request'].parse(raw ?? {});
        const owner = await actor();
        const binding = await plugin.setup();
        if (binding.ownerId !== owner.ownerId) throw new Error('device_plugin_authority_changed');
        plugin.resetNative();
        return queries.control('request-permission');
      }
    ],
    [
      'device.execution.disconnect',
      async (raw) => {
        mobileDeviceExecutionPayloads['device.execution.disconnect'].parse(raw ?? {});
        await actor();
        plugin.resetNative();
        return queries.control('disconnect');
      }
    ],
    [
      'device.execution.query',
      async (raw) => {
        const query = mobileDeviceExecutionPayloads['device.execution.query'].parse(raw);
        const owner = await actor();
        const scope = JSON.stringify(await plugin.current('computer.query'));
        return queries.query(
          query,
          async () => {
            const live = await actor();
            if (
              live.ownerId !== owner.ownerId ||
              live.deviceId !== owner.deviceId ||
              scope !== JSON.stringify(await plugin.current('computer.query'))
            )
              throw new Error('device_plugin_authority_changed');
          },
          abort.signal
        );
      }
    ],
    [
      'device.execution.describe',
      async (raw) => {
        mobileDeviceExecutionPayloads['device.execution.describe'].parse(raw ?? {});
        await actor();
        try {
          await plugin.current();
          return await provider.describe();
        } catch {
          return { available: false, reason: 'device_plugin_unavailable' };
        }
      }
    ],
    [
      'device.execution.open',
      async (raw) => {
        const parsed = openInput.parse(raw),
          resourceId = newEntityId();
        return input.driver.coordinate('device-primary-display', () =>
          execute('open', resourceId, async (owner) => {
            // The single driver owns this physical display. Reserve the lifecycle
            // under its original mutex BEFORE native open can switch foreground apps.
            if (
              await store.countResourcesByNode(owner.deviceId, [
                'requested',
                'provisioning',
                'ready',
                'active',
                'draining',
                'quarantined'
              ])
            )
              throw new Error('device_surface_busy');
            const caps = await provider.describe();
            if (!caps.available) throw new Error('device_execution_unavailable');
            const opened = await resources.provision({
              resourceId,
              ownerSubjectId: owner.ownerId,
              scope: { tenantId: owner.scope.tenantId, workspaceId: 'personal' },
              exclusivityKey: `${owner.deviceId}:primary-display`,
              spec: {
                resourceId,
                kind: 'computer',
                providerId: caps.providerId,
                providerVersion: caps.providerVersion,
                nodeId: owner.deviceId,
                launchMode: 'attach',
                attachEndpointRef: endpoint,
                appRef: parsed.appRef
              }
            });
            if (opened.status !== 'ready')
              return {
                status: opened.status,
                resourceId,
                ...(opened.status === 'quarantined' ? { reason: opened.reason } : {})
              };
            const lease = await leases.acquire({
              resourceId,
              holder: { kind: 'controller', subjectId: owner.ownerId },
              mode: 'human',
              ttlMs: 60_000
            });
            if ('refused' in lease) {
              await resources.close({ resourceId, reason: 'user_stop' });
              throw new Error(lease.refused);
            }
            controllers.set(
              resourceId,
              control.grantToken({
                resourceId,
                subjectId: owner.ownerId,
                leaseId: lease.id,
                fence: Number(lease.fence)
              }).token
            );
            if (input.facility.renewWindow && input.facility.stopWindow) {
              const initial = calls.get(resourceId)!;
              const binding = opened.binding;
              const renewal = new DeviceWindowRenewal({
                validate: async () => {
                  const current = await actor();
                  const resource = await store.getResource(resourceId);
                  const activation = await store.currentActivation(resourceId);
                  const token = await control.authorize(controllers.get(resourceId) ?? '');
                  if (
                    current.ownerId !== owner.ownerId ||
                    current.deviceId !== owner.deviceId ||
                    !resource ||
                    !activation ||
                    !['ready', 'active'].includes(resource.status) ||
                    resource.quiescentPending ||
                    permissionDigest(activationBinding(resource, activation)) !==
                      permissionDigest(binding) ||
                    JSON.stringify(await plugin.screen()) !== initial.scope ||
                    'refused' in token
                  )
                    throw new Error('device_window_authority_changed');
                  return token.token.fence;
                },
                renew: (fence) => input.facility.renewWindow!(JSON.stringify(binding), fence),
                stop: () => input.facility.stopWindow!(resourceId)
              });
              windows.set(resourceId, renewal);
              renewal.start();
            }
            return { resourceId, binding: opened.binding, deadline: lease.deadlineAt };
          })
        );
      }
    ],
    [
      'device.execution.observe',
      async (raw) => {
        const parsed = observeInput.parse(raw);
        return execute('observe', parsed.resourceId, async (owner) => {
          const envelope = await humanEnvelope(parsed.resourceId, parsed.request);
          const observation = await provider.observeHuman(
            envelope.binding,
            parsed.request,
            envelope,
            abort.signal
          );
          await input.validateObservation(owner, observation);
          // Disclosure after attachment IO rechecks the same owner, lease and plugin binding.
          await checkCall({
            operation: 'human-observe',
            incarnation: '',
            binding: envelope.binding,
            envelope,
            request: parsed.request
          });
          return observation;
        });
      }
    ],
    [
      'device.execution.close',
      async (raw) => {
        const { resourceId } = resourceInput.parse(raw);
        // Closing relinquishes authority even when the plugin was disabled.
        const owner = await actor();
        if ((await store.getResource(resourceId))?.ownerSubjectId !== owner.ownerId)
          throw new Error('device_resource_unavailable');
        const result = await resources.close({ resourceId, reason: 'user_stop' });
        windows.get(resourceId)?.dispose();
        windows.delete(resourceId);
        if (result.status === 'closed') input.facility.finishWindow?.(resourceId);
        else input.facility.stopWindow?.(resourceId);
        controllers.delete(resourceId);
        return result.status === 'closed'
          ? result
          : { status: result.status, resourceId, leftovers: result.leftovers };
      }
    ]
  ]);
  async function release(suspending = false) {
    for (const window of windows.values()) window.dispose();
    windows.clear();
    abort.abort();
    queries.cancel();
    if (input.facility.control) queries.control(suspending ? 'suspend' : 'disconnect');
    for (const resourceId of controllers.keys())
      await resources.close({ resourceId, reason: 'host_shutdown' });
    controllers.clear();
    return provider.dispose();
  }
  let suspension: Awaited<ReturnType<typeof release>> | undefined;
  return {
    entries,
    plugin,
    store,
    get provider() {
      return provider;
    },
    async suspend() {
      if (stopped || suspended) return;
      suspended = true;
      suspension = await release(true);
    },
    async resume() {
      if (stopped || !suspended) return;
      // No old gesture, lease or queued request resumes. Unconfirmed cleanup
      // remains unavailable until explicit recovery in the native lifecycle lane.
      if (!suspension || suspension.leftovers) return;
      try {
        await plugin.current();
      } catch {
        if (!input.facility.control) return;
        plugin.resetNative();
      }
      abort = new AbortController();
      provider = createProvider();
      resources = new ResourceManager({ store, provider });
      suspended = false;
    },
    async close() {
      stopped = true;
      return release();
    }
  };
}
