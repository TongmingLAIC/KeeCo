import {
  StandardPluginError,
  type StandardActor,
  type StandardPluginService
} from '@keeco/plugin-platform';
import type { SqliteDatabase } from '@keeco/storage';
import type { DiscoveredMcpService } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import type { RuntimePluginControls } from '../../../composition/control.js';
import { detectLocalLinkeeMem, isLocalLinkeeMem, type openLocalLinkeeMem } from './local-client.js';
import { isShippedLinkeeMemDigest } from './offer.js';
import type { MemoryServerStatus } from '../public.js';

type Owner = { ownerId: string; tenantId: string; userId: string };
export interface MemoryServerHost {
  target: Awaited<ReturnType<typeof openLocalLinkeeMem>>;
  controls: Pick<RuntimePluginControls, 'view' | 'change'>;
  listener: {
    status(): { listening: boolean; failed: boolean; origin?: string };
    start(): Promise<unknown>;
    releaseMemoryListener(): Promise<unknown>;
    restoreMemoryGrants(): Promise<unknown>;
  };
  currentOwner(): Promise<Owner | null>;
  coordinate: SqliteDatabase['coordinate'];
  scan(force?: boolean): Promise<{
    listeners: (DiscoveredMcpService & { protocolVersion?: string })[];
    scanFailed: boolean;
  }>;
  existingClient(actor: StandardActor, id: string, url: string): Promise<string>;
  availableComponents(
    actor: StandardActor
  ): Promise<readonly { installationId: string; componentId: string }[] | undefined>;
  connectionIssue?(
    actor: StandardActor,
    id: string,
    url: string
  ): Promise<'connection' | 'authorization' | undefined>;
  connect(
    actor: StandardActor,
    id: string,
    url: string,
    consent: boolean,
    protocolVersion?: string
  ): Promise<unknown>;
  hosted?:
    | {
        start(actor: StandardActor, ownerId: string): Promise<void>;
        origin(): string | undefined;
        status(actor: StandardActor): Promise<{ libraryId: string; origin: string } | undefined>;
        stop(actor: StandardActor): Promise<void>;
      }
    | undefined;
  engineAvailable(): boolean;
  restoreFailed(): void;
}

/** The plugin coordinates its client/server mode; all host effects use injected, authorized ports. */
export function createMemoryServerHost(options: MemoryServerHost) {
  let resumeHosted: (() => Promise<void>) | undefined;
  let starting = false;
  async function startHosted(actor: StandardActor, ownerId: string) {
    starting = true;
    try {
      await options.hosted?.start(actor, ownerId);
    } finally {
      starting = false;
    }
  }
  async function externalScan(force?: boolean) {
    const scan = await options.scan(force);
    const ours = [options.listener.status().origin, options.hosted?.origin()];
    return {
      ...scan,
      listeners: scan.listeners.filter((peer) => !ours.includes(URL.parse(peer.url)?.origin))
    };
  }
  async function localStatus(actor: StandardActor): Promise<MemoryServerStatus> {
    const engine = await options.controls.view('keeco.memory');
    const listener = options.listener.status();
    if (engine.status === 'failed') return { state: 'failed', reason: 'engine' };
    if (!engine.available) return { state: 'unavailable', reason: 'engine' };
    if (!engine.active || engine.status !== 'enabled')
      return { state: 'stopped', reason: 'engine' };
    if (!listener.listening)
      return { state: listener.failed ? 'failed' : 'stopped', reason: 'listener' };
    if (starting || resumeHosted) return { state: 'starting' };
    const hosted = await options.hosted?.status(actor);
    if (options.hosted && !hosted) return { state: 'failed', reason: 'engine' };
    return {
      state: 'running',
      ...('origin' in listener ? { origin: listener.origin } : {}),
      ...hosted
    };
  }
  async function ownerControl(actor: StandardActor) {
    const owner = await options.currentOwner();
    const allowed = async () => {
      const current = await options.currentOwner();
      return (
        !!owner &&
        current?.ownerId === owner.ownerId &&
        current.tenantId === actor.tenantId &&
        current.userId === actor.subjectId &&
        actor.subjectKind === 'user'
      );
    };
    if (!owner || !(await allowed()))
      throw new StandardPluginError('unauthorized', 'Host owner required');
    return { owner, allowed };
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
      const { owner, allowed } = await ownerControl(actor);
      await options.coordinate('linkeemem-start', async () => {
        const engine = await options.controls.view('keeco.memory');
        if (engine.active || engine.status === 'enabled') {
          const result = await options.controls.change(
            'keeco.memory',
            engine.revision,
            false,
            newEntityId(),
            owner.ownerId,
            allowed
          );
          if (result.status !== 'disabled') throw new Error('memory_engine_unavailable');
        }
        await options.hosted?.stop(actor);
        await options.target?.setServing(actor, false);
        await options.listener.releaseMemoryListener();
      });
    },
    async status(actor) {
      const target = options.target?.selected(actor);
      if (target && options.target) {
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
          ...(target.serve_local ? { localServer: await localStatus(actor) } : {})
        };
      }
      return localStatus(actor);
    },
    async start(actor, installationId, endpoint, mode) {
      const { owner, allowed } = await ownerControl(actor);
      await options.coordinate('linkeemem-start', async () => {
        const target =
          mode === 'server'
            ? undefined
            : await options.target!.select(
                actor,
                installationId,
                () => externalScan(true),
                options.existingClient,
                endpoint
              );
        const engine = await options.controls.view('keeco.memory');
        if (target) {
          if (!target.serve_local && engine.active)
            await options.controls.change(
              'keeco.memory',
              engine.revision,
              false,
              newEntityId(),
              owner.ownerId,
              allowed
            );
          if (!target.serve_local) {
            await options.hosted?.stop(actor);
            await options.listener.releaseMemoryListener();
          }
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
        const wasListening = options.listener.status().listening;
        const promoteClient = mode === 'server' && options.target.selected(actor)?.serve_local === 0;
        let enabledRevision: number | undefined;
        let listenerAttempted = false;
        try {
          if (promoteClient) await options.target.setServing(actor, true);
          if (engine.status !== 'enabled') {
            const result = await options.controls.change(
              'keeco.memory',
              engine.revision,
              true,
              newEntityId(),
              owner.ownerId,
              allowed
            );
            if (!engine.enabled) enabledRevision = result.revision;
            if (result.status !== 'enabled') throw new Error('memory_engine_unavailable');
          }
          listenerAttempted = true;
          await options.listener.start();
          await startHosted(actor, owner.ownerId);
        } catch (error) {
          if (listenerAttempted && !wasListening)
            await options.listener.releaseMemoryListener().catch(() => options.restoreFailed());
          if (enabledRevision !== undefined)
            await options.controls
              .change('keeco.memory', enabledRevision, false, newEntityId(), owner.ownerId, allowed)
              .then((result) => {
                if (result.status !== 'disabled') options.restoreFailed();
              })
              .catch(() => options.restoreFailed());
          if (promoteClient)
            await options.target.setServing(actor, false).catch(() => options.restoreFailed());
          throw error;
        }
      });
    }
  };
  return {
    ...server,
    async resumeHosted() {
      const resume = resumeHosted;
      resumeHosted = undefined;
      await resume?.().catch(() => options.restoreFailed());
    },
    async restore(service: StandardPluginService) {
      const owner = await options.currentOwner();
      if (owner && options.listener && options.target) {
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
            const engine = await options.controls.view('keeco.memory');
            if (target && !target.serve_local && engine.active) {
              await options.controls.change(
                'keeco.memory',
                engine.revision,
                false,
                newEntityId(),
                owner.ownerId,
                async () => (await options.currentOwner())?.ownerId === owner.ownerId
              );
            } else if ((!target || target.serve_local) && engine.active) {
              await options.listener.start();
              if (options.hosted)
                resumeHosted = () =>
                  options.coordinate('linkeemem-start', async () => {
                    if (
                      (await options.currentOwner())?.ownerId === owner.ownerId &&
                      (await options.controls.view('keeco.memory')).active
                    )
                      await startHosted(actor, owner.ownerId);
                  });
            }
          } else if (options.engineAvailable()) await options.listener.restoreMemoryGrants();
        } catch {
          options.restoreFailed();
        }
      }
    }
  };
}

export { createManagedMemoryEngine } from './managed-engine.js';
