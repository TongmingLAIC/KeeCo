import { memoryHost } from '@keeco/plugins/composition/libraries/memory-host';
import type { StandardActor, StandardResourceContext } from '@keeco/plugin-platform';
import {
  MemoryStartError,
  type MemoryStartStage
} from '@keeco/plugins/composition/libraries/memory-status';
import type { openLocalStandardPlugins } from './local-standard-plugins.js';

type McpHost = Awaited<ReturnType<typeof openLocalStandardPlugins>>;

export function hostedLinkeeMem(
  root: string,
  operatorHome: string,
  mcp: () => McpHost | undefined
) {
  if (!memoryHost) throw new MemoryStartError('host_unavailable', 'environment');
  const { managedMemory, hostedMemoryDeclaration } = memoryHost;
  const engine = memoryHost.createManagedMemoryEngine(root, operatorHome);
  let binding: { installationId: string; owner: string; url: string } | undefined;
  const ownerKey = (actor: StandardActor) =>
    JSON.stringify([actor.tenantId, actor.subjectKind, actor.subjectId]);
  return {
    async start(actor: StandardActor, ownerId: string, onStage: (stage: MemoryStartStage) => void) {
      const host = mcp();
      if (!host) throw new MemoryStartError('host_unavailable', 'environment');
      const owner = ownerKey(actor);
      const peer = await engine.start(ownerId, onStage);
      try {
        onStage('register');
        const id = await host.installHostedMemory(actor);
        const same =
          binding?.owner === owner && binding.installationId === id && binding.url === peer.url;
        binding = { owner, installationId: id, url: peer.url };
        if (!same || !(await host.hostedMemoryReady(actor, id))) {
          onStage('connect');
          await host.approveHostedMemory(actor, id, peer.url, peer.token);
          onStage('enable');
          await host.enableHostedMemory(actor, id);
        }
      } catch (error) {
        binding = undefined;
        await engine.stop();
        throw error;
      }
    },
    origin() {
      const peer = engine.current();
      return peer ? new URL(peer.url).origin : undefined;
    },
    async status(actor: StandardActor) {
      const peer = engine.current();
      if (!peer || !binding || binding.owner !== ownerKey(actor)) return undefined;
      return (await mcp()?.hostedMemoryReady(actor, binding.installationId))
        ? { libraryId: binding.installationId, engineOrigin: new URL(peer.url).origin }
        : undefined;
    },
    resolve(context: StandardResourceContext) {
      const descriptor = context.component.descriptor.config;
      if (
        !descriptor ||
        typeof descriptor !== 'object' ||
        !('url' in descriptor) ||
        descriptor.url !== hostedMemoryDeclaration
      )
        return undefined;
      const peer = engine.current();
      return peer &&
        context.component.id === managedMemory.componentId &&
        binding?.owner === ownerKey(context.actor) &&
        binding.installationId === context.installationId
        ? { url: peer.url, serverName: managedMemory.serverName }
        : null;
    },
    async stop(actor: StandardActor) {
      try {
        if (binding?.owner === ownerKey(actor))
          await mcp()?.disableHostedMemory(actor, binding.installationId);
      } finally {
        binding = undefined;
        await engine.stop();
      }
    },
    close: engine.close
  };
}
