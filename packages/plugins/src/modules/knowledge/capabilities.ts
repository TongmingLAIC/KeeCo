import { z } from 'zod';
import type { CapabilityDefinition } from '@keeco/plugin-permissions';

/** Business schemas are shared by discovery, dispatch and approval matching. */
export const knowledgeSearchSchema = z.strictObject({
  query: z.string().trim().max(1000).default(''),
  offset: z.number().int().min(0).max(100000).default(0),
  limit: z.number().int().min(1).max(50).default(20)
});

export const knowledgeBaseSearchSchema = knowledgeSearchSchema.extend({
  baseIds: z.array(z.string().uuid()).min(1).max(50).optional()
});

export const knowledgeSourceSchema = z.strictObject({
  baseId: z.string().uuid(),
  engineDocumentId: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(100).default(30)
});

export function knowledgeToolSchema(capability: string) {
  return capability === 'knowledge.sources.read'
    ? knowledgeSourceSchema
    : knowledgeBaseSearchSchema;
}

/** Module-owned catalogue entries; the host merges these into its one catalogue. */
export const knowledgeCapabilityDefinitions = [
  {
    id: 'knowledge.search',
    title: '检索知识',
    description: '自行检索获准知识库，返回来源与覆盖范围。',
    domain: '知识',
    delegated: true
  },
  {
    id: 'knowledge.bases.search',
    title: '查找知识库',
    description: '发现可用知识库及索引状态。',
    domain: '知识',
    delegated: true
  },
  {
    id: 'knowledge.sources.read',
    title: '读取知识来源',
    description: '读取检索来源的文档片段。',
    domain: '知识',
    delegated: true
  }
] as const satisfies readonly CapabilityDefinition[];

export const knowledgeCapabilityIds = knowledgeCapabilityDefinitions.map(
  (definition) => definition.id
);
