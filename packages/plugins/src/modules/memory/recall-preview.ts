import type {
  MemoryDocumentView,
  MemoryScopeRef,
  MemoryRecallPreviewInput
} from '@keeco/contracts';
import { documentMaterials } from './method-materials.js';
import { personalRecall } from './personal-recall.js';
import { PRIORITIZED_RECALL, LINKEEMEM_RECALL, type ContextPolicyService } from '@keeco/harness';
import { CoreMemoryError, memoryMaterialDigest } from '@keeco/memory/portable';

/** A read-only preview using the same document authority and active selection policy. */
export async function previewMemoryRecall<Actor>(
  service: { document(actor: Actor, scope: MemoryScopeRef): Promise<MemoryDocumentView> },
  actor: Actor,
  input: MemoryRecallPreviewInput,
  policy: Pick<ContextPolicyService, 'select'>,
  signal: AbortSignal
) {
  const records = await Promise.all(
    input.scopes.map(async (scope) => ({
      scope,
      document: await service.document(actor, scope)
    }))
  );
  const available = records.flatMap(({ scope, document }) => {
    const text = document.memory.text;
    if (!document.enabled || !text) return [];
    return documentMaterials({
      source: {
        provider: 'keeco.memory',
        resourceType: scope.kind,
        id: JSON.stringify(scope),
        part: 'body',
        revision: String(document.revision),
        digest: memoryMaterialDigest(text)
      },
      visibility: document.private ? 'private' : 'resource',
      form: 'original',
      mediaType: 'text/plain',
      text,
      label: ''
    });
  });
  const { items, priority } = personalRecall(
    available,
    { prompt: input.query, previous: [] },
    [],
    true
  );
  const keyOf = ({ source }: (typeof items)[number]) =>
    source.part === 'body' ? source.id : JSON.stringify([source.id, source.part]);
  const materials = items.map((item) => ({
    key: keyOf(item),
    revision: item.source.revision,
    digest: item.source.digest,
    text: item.text,
    ...(priority.includes(item) ? { priority: priority.length - priority.indexOf(item) } : {})
  }));
  const selection = await policy.select(
    { query: input.query, materials, maxBytes: input.maxBytes },
    signal,
    priority.length ? PRIORITIZED_RECALL : LINKEEMEM_RECALL
  );
  for (const record of records) {
    if ((await service.document(actor, record.scope)).revision !== record.document.revision)
      throw new CoreMemoryError('memory_conflict');
  }
  return {
    selection,
    records: records.map(({ scope, document }) => {
      const parts = items.filter((item) => item.source.id === JSON.stringify(scope));
      const selected = parts.filter((item) => selection.selected.includes(keyOf(item)));
      const disposition = selected.length
        ? 'selected'
        : !document.enabled || !document.memory.text
          ? 'disabled'
          : selection.materials.some(
                (m) => m.disposition === 'budget' && parts.some((item) => keyOf(item) === m.key)
              )
            ? 'budget'
            : 'policy';
      return {
        scope,
        revision: document.revision,
        enabled: document.enabled,
        private: document.private,
        disposition,
        text: selected.length ? selected.map((item) => item.text).join('\n') : null
      };
    })
  };
}
