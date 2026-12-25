import { KNOWLEDGE_PERM_CONTENT_MANAGE, type KnowledgeService } from '@keeco/knowledge';
import type { KnowledgeProvider } from '../../../composition/slots/knowledge.provider.js';
import { createKnowledgeService } from '../service.js';
import { knowledgeConfigSchema } from '../config.js';
import { openKnowledge } from '../open.js';
import { knowledgeRegistration } from '../capabilities/knowledge.registration.js';
import { registerKnowledgeRoutes } from '../routes.js';

const provider: KnowledgeProvider<KnowledgeService> = {
  open: createKnowledgeService,
  localWriter(engine, config) {
    // Import and authorization must commit in the same local transaction.
    return config?.engine === 'embedded' ? createKnowledgeService(engine, config) : null;
  },
  async personal({ database, config, composition, permissions, onPollError }) {
    const { engine, service } = await openKnowledge(
      database,
      config ?? knowledgeConfigSchema.parse({})
    );
    const fiber = permissions
      ? await composition.mount(
          knowledgeRegistration({ engine, service, permissions, onPollError })
        )
      : null;
    return { service, tools: fiber?.ctx.knowledge.tools ?? [] };
  },
  routes(app, host, service, resourceActors) {
    registerKnowledgeRoutes(app, {
      resourceActors,
      service,
      resolveActor: async (request) => {
        const actor = host.actor(request);
        if (!actor) throw new Error('Knowledge route reached without a signed-in actor');
        return {
          ...actor,
          permissions: (await host.permits(actor, KNOWLEDGE_PERM_CONTENT_MANAGE))
            ? [KNOWLEDGE_PERM_CONTENT_MANAGE]
            : []
        };
      }
    });
  }
};
export default { order: 10, value: provider };
