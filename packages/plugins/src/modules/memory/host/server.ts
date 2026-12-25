import {
  StandardPluginError,
  type StandardActor,
  type StandardPluginService
} from '@keeco/plugin-platform';
import { detectLocalLinkeeMem, isLocalLinkeeMem } from './local-client.js';
import { isShippedLinkeeMemDigest } from './offer.js';
import {
  MemoryStartError,
  type MemoryStartActivity,
  type MemoryStartFailure,
  type MemoryStartStage,
  type MemoryServerStatus
} from '../public.js';

import type { MemoryServerHost } from '../../../composition/slots/memory.host.js';
export type { MemoryServerHost };
const stageFailure: Record<MemoryStartStage, string> = {
  plugin: 'engine_unavailable',
  listener: 'listener_failed',
  environment: 'engine_failed',
  launch: 'engine_failed',
  register: 'register_failed',
  connect: 'connect_failed',
  enable: 'enable_failed'
};

/** Keeps where a start stopped and why. A cause from outside the start chain still carries its own code as the detail. */
function startFailure(error: unknown, stage: MemoryStartStage): MemoryStartFailure {
  const at = new Date().toISOString();
  if (error instanceof MemoryStartError)
    return {
      code: error.code,
      stage: error.stage,
      ...(error.detail ? { detail: error.detail } : {}),
      at
    };
  const { code, reason, message } = (error ?? {}) as Record<string, unknown>;
  const detail = [code, reason, message]
    .filter((value): value is string => typeof value === 'string' && !!value)
    .filter((value, index, all) => all.indexOf(value) === index)
    .join(' ');
  return {
    code: stageFailure[stage],
    stage,
    ...(detail ? { detail: detail.slice(0, 200) } : {}),
    at
  };
}

/** The plugin coordinates its client/server mode; all host effects use injected, authorized ports. */
export function createMemoryServerHost(options: MemoryServerHost) {
  const control = options.target.serverControl;
  let resumeHosted: (() => Promise<void>) | undefined;
  let starting = false;
  // The latest server-mode start of this host process, in progress or finished.
  let activity: MemoryStartActivity | undefined;
  const stage = (name: MemoryStartStage) => {
    if (activity) activity.stage = name;
  };
  // The stage travels with a start in progress, and its cause with the state that start stopped at.
  const withActivity = (status: MemoryServerStatus): MemoryServerStatus =>
    status.state === 'starting' || activity?.failure
      ? { ...status, ...(activity ? { activity } : {}) }
      : status;
  async function externalScan(force?: boolean) {
    const scan = await options.scan(force);
    const ours = [options.listener.status().origin, options.hosted.origin()];
    return {
      ...scan,
      listeners: scan.listeners.filter((peer) => !ours.includes(URL.parse(peer.url)?.origin))
    };
  }
  async function localStatus(actor: StandardActor, ownerId: string): Promise<MemoryServerStatus> {
    if (!options.available()) return withActivity({ state: 'unavailable', reason: 'host' });
    if (starting || resumeHosted) return withActivity({ state: 'starting' });
    if (!(await control.read(ownerId))?.enabled)
      return withActivity(
        activity?.failure?.stage === 'listener'
          ? { state: 'failed', reason: 'listener' }
          : { state: 'stopped' }
      );
    const listener = options.listener.status();
    if (!listener.listening)
      return withActivity({
        state: listener.failed ? 'failed' : 'stopped',
        reason: 'listener'
      });
    const hosted = await options.hosted.status(actor);
    if (!hosted) return withActivity({ state: 'failed', reason: 'engine' });
    // The engine reports its own origin under its own name: `origin` stays the address of the
    // listener, which is the one clients are given.
    return withActivity({
      state: 'running',
      ...('origin' in listener ? { origin: listener.origin } : {}),
      ...hosted
    });
  }
  async function requireOwner(actor: StandardActor) {
    const owner = await options.currentOwner();
    if (
      !owner ||
      actor.subjectKind !== 'user' ||
      actor.tenantId !== owner.tenantId ||
      actor.subjectId !== owner.userId
    )
      throw new StandardPluginError('unauthorized', 'Host owner required');
    return owner;
  }
  const server: {
    detect: () => ReturnType<typeof detectLocalLinkeeMem>;
    peers(): Promise<{ endpoint: string }[]>;
    stop(actor: StandardActor): Promise<void>;
    status(actor: StandardActor): Promise<MemoryServerStatus>;
    start(
      actor: StandardActor,
      installationId: string,
      endpoint?: string,
      mode?: 'server'
    ): Promise<void>;
  } = {
    detect: () => detectLocalLinkeeMem(externalScan),
    async peers() {
      const { listeners, scanFailed } = await externalScan(true);
      const origin = options.listener.status().origin;
      const peers = listeners
        .filter(isLocalLinkeeMem)
        .filter((row) => new URL(row.url).origin !== origin);
      if (!peers.length && scanFailed) throw new Error('linkeemem_discovery_unavailable');
      return peers.map(({ url }) => ({ endpoint: url }));
    },
    async stop(actor) {
      await options.coordinate('linkeemem-start', async () => {
        const { ownerId } = await requireOwner(actor);
        await control.set(ownerId, false);
        activity = undefined;
        resumeHosted = undefined;
        try {
          await options.hosted.stop(actor);
        } finally {
          await options.listener.releaseMemoryListener();
        }
      });
    },
    async status(actor) {
      const { ownerId } = await requireOwner(actor);
      const local = await localStatus(actor, ownerId);
      const target = options.target.selected(actor);
      if (target) {
        const live = await options.availableComponents(actor);
        const id = target.client_installation ?? target.installation;
        const connected = !!live?.some(
          (row) => row.installationId === id && row.componentId === 'mcp:linkeemem'
        );
        const issue =
          !connected && options.connectionIssue
            ? await options.connectionIssue(actor, id, target.url)
            : undefined;
        return {
          ...options.target.clientStatus(target, connected, issue),
          ...(local.state !== 'stopped' || local.activity ? { localServer: local } : {})
        };
      }
      return local;
    },
    async start(actor, installationId, endpoint, mode) {
      await options.coordinate('linkeemem-start', async () => {
        const { ownerId } = await requireOwner(actor);
        const target =
          mode === 'server'
            ? undefined
            : await options.target.select(
                actor,
                installationId,
                () => externalScan(true),
                options.existingClient,
                endpoint
              );
        if (target) {
          if (!(await control.read(ownerId))) await control.set(ownerId, false);
          await options.connect(
            actor,
            target.client_installation ?? installationId,
            target.url,
            target.url === endpoint && !target.requires_auth,
            (await options.scan()).listeners.find((peer) => peer.url === target.url)
              ?.protocolVersion
          );
          return;
        }
        if (!options.available()) throw new MemoryStartError('host_unavailable', 'environment');
        resumeHosted = undefined;
        const wasListening = options.listener.status().listening;
        const wasHosted = !!options.hosted.origin();
        const attempt: MemoryStartActivity = {
          stage: 'listener',
          startedAt: new Date().toISOString()
        };
        activity = attempt;
        starting = true;
        try {
          await options.listener.start();
          stage('environment');
          await options.hosted.start(actor, ownerId, stage);
          if ((await requireOwner(actor)).ownerId !== ownerId)
            throw new StandardPluginError('unauthorized', 'Host owner changed');
          await control.set(ownerId, true);
        } catch (error) {
          attempt.failure = startFailure(error, attempt.stage);
          attempt.stage = attempt.failure.stage;
          if (!wasHosted && options.hosted.origin())
            await options.hosted
              .stop(actor)
              .catch((cause: unknown) => options.restoreFailed(cause, 'rollback'));
          if (!wasListening)
            await options.listener
              .releaseMemoryListener()
              .catch((cause: unknown) => options.restoreFailed(cause, 'rollback'));
          throw error;
        } finally {
          starting = false;
        }
      });
    }
  };
  return {
    ...server,
    async resumeHosted() {
      const resume = resumeHosted;
      resumeHosted = undefined;
      if (!resume) return;
      activity = { stage: 'environment', startedAt: new Date().toISOString() };
      starting = true;
      await resume()
        .catch((error: unknown) => {
          if (activity) {
            activity.failure = startFailure(error, activity.stage);
            activity.stage = activity.failure.stage;
          }
          options.restoreFailed(error, 'resume');
        })
        .finally(() => {
          starting = false;
        });
    },
    async restore(service: StandardPluginService) {
      const owner = await options.currentOwner();
      if (owner && options.available()) {
        try {
          const installed = await service.listInstallations(
            { tenantId: owner.tenantId, subjectId: owner.userId, subjectKind: 'user' },
            'mcp-server'
          );
          const receipt = installed.find(
            ({ revision, installation }) =>
              isShippedLinkeeMemDigest(revision.digest) &&
              installation.scopeKind === 'user' &&
              installation.scopeId === owner.userId &&
              installation.observedState !== 'tombstoned'
          );
          if (receipt) {
            const actor = {
              tenantId: owner.tenantId,
              subjectKind: 'user' as const,
              subjectId: owner.userId
            };
            const target = await options.target.restore(
              actor,
              receipt.installation.id,
              options.existingClient
            );
            if (!(await control.read(owner.ownerId)))
              await control.initialize(
                owner.ownerId,
                (!target || !!target.serve_local) && (await options.legacyCoreActive())
              );
            if ((await control.read(owner.ownerId))?.enabled) {
              await options.listener.start();
              resumeHosted = () =>
                options.coordinate('linkeemem-start', async () => {
                  if (
                    (await options.currentOwner())?.ownerId === owner.ownerId &&
                    (await control.read(owner.ownerId))?.enabled
                  )
                    await options.hosted.start(actor, owner.ownerId, stage);
                });
            }
          } else if (
            (await control.read(owner.ownerId))?.enabled !== false &&
            (await options.legacyCoreActive())
          )
            await options.listener.restoreMemoryGrants();
        } catch (error) {
          options.restoreFailed(error, 'restore');
        }
      }
    }
  };
}

export { createManagedMemoryEngine } from './managed-engine.js';
