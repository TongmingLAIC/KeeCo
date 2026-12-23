import type { BrowsableMemoryLibraries } from '../host/library-registration.js';
import { memoryRegistryContribution } from '../host/registry.js';
import { mcpRegistrationDocumentSchema } from '@keeco/contracts';
import { StandardPluginError, type StandardActor } from '@keeco/plugin-platform';
import { z } from 'zod';
import type { StandardLifecycle } from '../../../composition/slots/standard.lifecycle.js';
import {
  installedPreviousLinkeeMem,
  isShippedLinkeeMemDigest,
  linkeeMemInstallRevision,
  linkeeMemOffer
} from '../host/offer.js';
import { linkeeMemConnection, memoryManagement, type MemoryServerStatus } from '../public.js';

declare module '../../../composition/slots/standard.lifecycle.js' {
  interface StandardPluginHosts {
    browsableMemoryLibraries?: BrowsableMemoryLibraries;
    memoryServer?: {
      detect?(): Promise<{ url: string; requiresAuthorization?: true } | undefined>;
      status(actor: StandardActor): Promise<MemoryServerStatus>;
      start?(
        actor: StandardActor,
        installationId: string,
        endpoint?: string,
        mode?: 'server'
      ): Promise<void>;
      stop?(actor: StandardActor): Promise<void>;
      peers?(): Promise<{ endpoint: string }[]>;
    };
  }
}

const schema = z.strictObject({
  idempotencyKey: z.string().min(1).max(200).optional(),
  mode: z.literal('server').optional(),
  $schema: mcpRegistrationDocumentSchema.shape.$schema,
  mcpServers: mcpRegistrationDocumentSchema.shape.mcpServers.optional()
});
const failure = (error: string, status: number) => ({ error, status });
const invalid = failure('invalid_package', 400);
const installFailure = failure('memory_install_failed', 409);
const unavailable = failure('memory_server_unavailable', 503);
const lifecycle: StandardLifecycle = {
  key: linkeeMemOffer.key,
  packageKey: linkeeMemOffer.agentPlugin.packageKey,
  runtimeKey: memoryManagement.key,
  privateDirectories: [linkeeMemConnection.serverName],
  webHosts(view) {
    return {
      memoryServer: {
        async status() {
          const engine = await view();
          if (engine?.active && engine.status === 'enabled') return { state: 'embedded' };
          if (engine?.status === 'failed') return { state: 'failed', reason: 'engine' };
          return { state: 'unavailable', reason: 'host' };
        }
      }
    };
  },
  catalog({ memoryServer, browsableMemoryLibraries }) {
    return {
      offer: linkeeMemOffer,
      registry: memoryRegistryContribution(memoryServer, browsableMemoryLibraries)
    };
  },
  matches: isShippedLinkeeMemDigest,
  previous: installedPreviousLinkeeMem,
  revision: linkeeMemInstallRevision,
  installFailure,
  create({ memoryServer: server }, service) {
    return {
      managedMcp: {
        integration: linkeeMemConnection.serverName,
        conflict: 'linkeemem_managed_by_plugin',
        async resolve(actor, target, library) {
          if (!/^(127(?:\.\d+){3}|\[::1\])$/.test(target.hostname)) return;
          const state = await server?.status(actor);
          if (state?.endpoint === target.href && state.installationId) return state.installationId;
          if (
            !library &&
            server?.detect &&
            (await server.detect().catch(() => undefined))?.url === target.href
          )
            return null;
        }
      },
      prepare(input) {
        const { idempotencyKey, mode, mcpServers } = schema.parse(input);
        let endpoint: string | undefined;
        if (mcpServers) {
          const entries = Object.values(mcpServers);
          const entry = entries[0];
          if (
            mode ||
            entries.length !== 1 ||
            !entry ||
            !('url' in entry) ||
            entry.type === 'sse' ||
            Object.keys(entry.headers ?? {}).length
          )
            return invalid;
          const target = new URL(entry.url);
          if (
            !['http:', 'https:'].includes(target.protocol) ||
            target.username ||
            target.password ||
            target.hash ||
            target.search
          )
            return invalid;
          endpoint = target.href;
        }
        return {
          idempotencyKey,
          async start(actor, installation, warn) {
            if (installation.observedState === 'tombstoned') return installFailure;
            if (!server) return unavailable;
            if (server.start) {
              await service.assertAction(actor, 'enable', { installationId: installation.id });
              try {
                await server.start(actor, installation.id, endpoint, mode);
              } catch (cause) {
                if (cause instanceof StandardPluginError && cause.code === 'unauthorized')
                  throw cause;
                if (cause instanceof Error && cause.message === 'linkeemem_endpoint_changed')
                  return failure('memory_target_changed', 409);
                if (cause instanceof Error && cause.message === 'linkeemem_discovery_unavailable')
                  return failure('memory_discovery_failed', 503);
                warn(
                  (cause as { code?: unknown })?.code ?? (cause as Error)?.message,
                  'Memory server start failed'
                );
              }
            }
            const observed = await server.status(actor).catch(() => null);
            const status: MemoryServerStatus | null =
              mode === 'server' ? (observed?.localServer ?? observed) : observed;
            if (
              status?.state === 'client' &&
              (status.reason === 'connection' || (endpoint && !status.requiresAuthorization))
            )
              return failure('memory_client_failed', 502);
            if (
              status &&
              (mode === 'server'
                ? ['running', 'embedded']
                : ['running', 'embedded', 'client', 'connected']
              ).includes(status.state)
            )
              return { server: status };
            if (status?.state === 'unavailable' && status.reason === 'host') return unavailable;
            return failure(
              status?.reason === 'discovery'
                ? 'memory_discovery_failed'
                : status?.reason === 'listener'
                  ? 'memory_listener_failed'
                  : 'memory_engine_failed',
              503
            );
          }
        };
      },
      routes: [
        {
          method: 'get',
          path: '/api/v1/standard-plugins/builtins/memory/peers',
          async run(actor) {
            await service.assertAction(actor, 'read');
            if (!server?.peers) return unavailable;
            try {
              return { value: { peers: await server.peers() } };
            } catch {
              return failure('memory_discovery_failed', 503);
            }
          }
        },
        {
          method: 'post',
          path: '/api/v1/standard-plugins/builtins/memory/server/stop',
          async run(actor) {
            const receipt = (await service.listInstallations(actor)).find(
              ({ installation, revision }) =>
                revision.packageKey === linkeeMemOffer.agentPlugin.packageKey &&
                isShippedLinkeeMemDigest(revision.digest) &&
                installation.scopeKind === 'user' &&
                installation.scopeId === actor.subjectId &&
                installation.observedState !== 'tombstoned'
            );
            if (!server?.stop) return failure('memory_server_unavailable', 409);
            await service.assertAction(
              actor,
              'disable',
              receipt
                ? { installationId: receipt.installation.id }
                : {
                    packageKey: linkeeMemOffer.agentPlugin.packageKey,
                    scopeKind: 'user',
                    scopeId: actor.subjectId
                  }
            );
            await server.stop(actor);
            return { value: await server.status(actor) };
          }
        },
        {
          method: 'get',
          path: '/api/v1/standard-plugins/builtins/memory/server',
          async run(actor, query) {
            await service.assertAction(actor, 'read');
            if ((query as { prepare?: string }).prepare === '1' && server?.detect) {
              const endpoint = await server.detect();
              if (endpoint)
                return {
                  value: {
                    state: 'client',
                    endpoint: endpoint.url,
                    ...(endpoint.requiresAuthorization ? { requiresAuthorization: true } : {})
                  }
                };
            }
            return {
              value: server ? await server.status(actor) : { state: 'unavailable', reason: 'host' }
            };
          }
        }
      ]
    };
  }
};
export default { order: 0, value: lifecycle };
