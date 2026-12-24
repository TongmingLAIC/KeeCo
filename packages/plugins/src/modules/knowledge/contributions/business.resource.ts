import { postgresEngine } from '@keeco/storage';
import type { BusinessResource } from '../../../composition/slots/business.resource.js';
import {
  knowledgeRegistration,
  type KnowledgeService
} from '../capabilities/knowledge.registration.js';

declare module '../../../composition/slots/business.resource.js' {
  interface BusinessOptions {
    knowledge?: KnowledgeService | null;
  }
}

const register: BusinessResource = async (options, mount) => {
  if (!options.knowledge) return;
  const fiber = await mount(
    knowledgeRegistration({
      engine: postgresEngine(options.pool, { detached: true }),
      permissions: options.permissions,
      service: options.knowledge,
      ...(options.onPollError ? { onPollError: options.onPollError } : {})
    })
  );
  return { tools: fiber.ctx.knowledge.tools };
};
export default { order: 10, value: register };
