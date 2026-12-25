import entries, {
  type KnowledgeProvider,
  type SlotProviders
} from './bindings/knowledge.provider.js';
export type KnowledgeSource = ReturnType<SlotProviders[number]['value']['open']>;
export function selectKnowledgeProvider<Service>(providers: readonly KnowledgeProvider<Service>[]) {
  if (providers.length > 1) throw new Error('duplicate_knowledge_provider');
  return providers[0];
}
export const knowledgeProvider: KnowledgeProvider<KnowledgeSource> | undefined =
  selectKnowledgeProvider<KnowledgeSource>(entries);
