export { knowledgeConfigSchema, type KnowledgeConfig } from './config.js';
export { knowledgeEngine, knowledgeRepository } from './repository.js';
export { createKnowledgeService } from './service.js';
export {
  knowledgeSearchSchema,
  knowledgeBaseSearchSchema,
  knowledgeSourceSchema,
  knowledgeToolSchema,
  knowledgeCapabilityDefinitions,
  knowledgeCapabilityIds
} from './capabilities.js';
export { knowledgeTools, type KnowledgeToolsOptions } from './tools.js';
export {
  createKnowledgePlugin,
  KnowledgeHost,
  KNOWLEDGE_PLUGIN_NAME,
  type KnowledgePluginOptions
} from './plugin.js';

export * from '@keeco/knowledge';
export {
  embeddedKnowledgeChunksTable,
  embeddedKnowledgeDatasetsTable,
  embeddedKnowledgeDocumentsTable,
  knowledgeBasesTable,
  knowledgeDocumentsTable,
  openKnowledge
} from './open.js';
