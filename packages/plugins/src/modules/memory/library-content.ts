import { z } from 'zod';

export const libraryMemoryPageSize = 20;

export function canExpandLibraryGraph(nodes: number, edges: number) {
  return nodes > 0 && nodes <= 100 && edges <= 300;
}

const documentPath = z
  .string()
  .max(4096)
  .regex(/^(?:notes|uploads)(?:\/[^./\p{Cc}][^/\p{Cc}]*|\\[^./\\\p{Cc}][^/\\\p{Cc}]*)$/u);
const query = z.string().trim().min(1).max(512);
const documentVersion = z.string().regex(/^(?:sha256:)?[a-f0-9]{64}$/);
export const libraryReadSchema = z.discriminatedUnion('view', [
  z.strictObject({ view: z.literal('graph'), complete: z.literal(true).optional() }),
  z.strictObject({ view: z.literal('entities'), query }),
  z.strictObject({ view: z.literal('neighbors'), entity: z.string().min(1).max(4096) }),
  z.strictObject({
    view: z.literal('memories'),
    query: query.optional(),
    offset: z.int().nonnegative().optional()
  }),
  z.strictObject({ view: z.literal('documents') }),
  z.strictObject({ view: z.literal('documentIndex') }),
  z.strictObject({ view: z.literal('evolutionStatus') }),
  z.strictObject({
    view: z.literal('document'),
    source: documentPath,
    cursor: z.strictObject({ offset: z.int().positive(), version: documentVersion }).optional()
  }),
  z.strictObject({
    view: z.literal('passages'),
    query,
    source: documentPath.optional()
  })
]);
export type LibraryRead = z.infer<typeof libraryReadSchema>;

const counts = z.record(z.string(), z.number().int().nonnegative());
const entity = z.object({ id: z.string(), label: z.string(), type: z.string() });
const edge = z.object({
  source: z.string(),
  target: z.string(),
  relation: z.string(),
  weight: z.number().nullable().optional()
});
export const libraryGraphSchema = z.object({
  nodes: z.number().int().nonnegative(),
  edges: z.number().int().nonnegative(),
  node_types: counts,
  relations: counts,
  graph: z
    .object({
      nodes: z.array(entity).max(300),
      edges: z.array(edge).max(1500),
      truncated: z.boolean()
    })
    .optional()
});
export const libraryEntitiesSchema = z.object({
  entities: z.array(entity)
});
export const libraryNeighborsSchema = z.object({
  entity: z.string(),
  truncated: z.boolean(),
  edges: z.array(edge)
});
const memories = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      content: z.string(),
      kind: z.string(),
      person: z.string(),
      layer: z.string().optional(),
      agent: z.string().optional(),
      createdAt: z.string().optional(),
      occurredAt: z.string().optional(),
      recallCount: z.int().nonnegative().optional(),
      lastRecalledAt: z.string().optional(),
      status: z.string().optional()
    })
  ),
  total: z.int().nonnegative().optional()
});
const passages = z.object({
  results: z.array(
    z.object({
      id: z.string(),
      text: z.string(),
      source: z.string().nullable()
    })
  )
});

export function projectLibraryPassages(
  result: unknown,
  selected?: { path: string; sources: string[] }
) {
  const { results } = passages.parse(result);
  return {
    view: 'passages' as const,
    results: selected
      ? results
          .filter((hit) => hit.source !== null && selected.sources.includes(hit.source))
          .map((hit) => ({ ...hit, source: selected.path }))
      : results
  };
}

// Strip all unprojected fields, including upstream session IDs, graph evidence
// paths and retrieval internals, before returning content to the browser.
export function projectLibraryContent(view: LibraryRead['view'], result: unknown) {
  switch (view) {
    case 'graph': {
      const graph: z.infer<typeof libraryGraphSchema> & { consoleAuthorization?: 'available' } =
        libraryGraphSchema.parse(result);
      return { view, ...graph };
    }
    case 'entities':
      return { view, ...libraryEntitiesSchema.parse(result) };
    case 'neighbors':
      return { view, ...libraryNeighborsSchema.parse(result) };
    case 'memories':
      return { view, ...memories.parse(result) };
    case 'documentIndex':
      return { view, ...z.object({ chunks: z.int().nonnegative() }).parse(result) };
    case 'evolutionStatus':
      return {
        view,
        ...z
          .object({
            enabled: z.boolean(),
            configured: z.boolean(),
            pendingSessions: z.int().nonnegative(),
            pendingMaterials: z.int().nonnegative()
          })
          .parse(result)
      };
    case 'documents': {
      const { items } = z
        .object({
          items: z.array(z.object({ path: z.string(), kind: z.string(), size: z.number().int() }))
        })
        .parse(result);
      return {
        view,
        items: items.flatMap(({ kind, path, size }) => {
          const parsed = documentPath.safeParse(path);
          return kind === 'docs' && parsed.success
            ? [{ path: path.replace(/^(notes|uploads)\\/, '$1/'), source: parsed.data, size }]
            : [];
        })
      };
    }
    case 'passages':
      return projectLibraryPassages(result);
    case 'document': {
      const { text, offset, next_offset, sha256 } = z
        .object({
          text: z.string().max(40_000),
          offset: z.int().nonnegative(),
          next_offset: z.int().positive().nullable(),
          sha256: documentVersion
        })
        .parse(result);
      return {
        view,
        text,
        offset,
        version: sha256,
        next: next_offset === null ? null : { offset: next_offset, version: sha256 }
      };
    }
  }
}
export type LibraryContent = ReturnType<typeof projectLibraryContent>;
