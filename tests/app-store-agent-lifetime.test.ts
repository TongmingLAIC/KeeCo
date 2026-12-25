import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { FastifyRequest } from 'fastify';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { AgentLifecycleService, openSqliteAgentPlatformStore } from '@keeco/agent-platform';
import { AgentPublicationSource } from '@keeco/plugins/composition/bindings/agent.publication';
import {
  pluginResourceRegistration,
  openComposition,
  sqliteOwnerRegistration
} from '@keeco/plugins/composition';
import { agentStorePublisher } from '../apps/api/src/agent-store-publication.js';
it('does not publish through captured objects after their Cordis provider is disposed or replaced', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-agent-store-lifetime-'));
  const context = new Context();
  const composition = openComposition(context, [
    { id: 'db', name: '@keeco/storage-sqlite' },
    { id: 'store', name: '@keeco/plugin-platform/resources' }
  ]);
  try {
    await composition.mount(sqliteOwnerRegistration(join(root, 'isolated.sqlite')));
    const fiber = await composition.mount(pluginResourceRegistration({ sqlite: true }));
    const services = context.pluginResources;
    const store = await openSqliteAgentPlatformStore(context.sqliteDatabase);
    const source = new AgentPublicationSource(services.catalog, store, {
      authorize: async () => false,
      owner: async () => null
    });
    services.attachAgentSource!(source);
    const publish = agentStorePublisher(
      source,
      store,
      new AgentLifecycleService(store),
      services,
      () => context.pluginResources
    );
    await fiber.dispose();
    await expect(
      Promise.resolve().then(() =>
        services.verifyInstalledSkillDependency!(
          { kind: 'account', id: newEntityId() },
          {
            tenantId: newEntityId(),
            revisionId: newEntityId(),
            revisionDigest: `sha256:${'0'.repeat(64)}`
          },
          { itemId: newEntityId(), versionId: newEntityId() }
        )
      )
    ).rejects.toMatchObject({ code: 'app_store_unavailable' });
    const command = {
      tenantId: newEntityId(),
      agentId: newEntityId(),
      revisionId: newEntityId(),
      actor: newEntityId(),
      channel: 'stable' as const
    };
    await expect(publish({} as FastifyRequest, command)).rejects.toMatchObject({
      code: 'app_store_unavailable'
    });
    const replacement = context.plugin(pluginResourceRegistration({ sqlite: true }).plugin);
    await replacement;
    await expect(publish({} as FastifyRequest, command)).rejects.toMatchObject({
      code: 'app_store_unavailable'
    });
    expect(
      (await context.sqliteDatabase.query('SELECT * FROM plugin_resource_items')).rows
    ).toEqual([]);
    await replacement.dispose();
  } finally {
    await composition.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
