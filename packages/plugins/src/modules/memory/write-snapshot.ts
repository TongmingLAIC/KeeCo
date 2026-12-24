import type {} from '@keeco/harness/runtime/agent-loop';
import { readReferenceProjection, type RunRecord } from '@keeco/agent-runtime/portable';
import type { Message } from '@keeco/harness/runtime/types';
import { joinContextSections } from '@keeco/harness/runtime/context';
import {
  CoreMemoryError,
  memoryWritePolicySchema,
  parseResourceMemoryMaterials,
  type MemoryWritePolicy
} from '@keeco/memory/portable';
import { isDocumentPart } from './method-materials.js';

/** Only a whole, visible document at the proposed call's revision may be replaced. */
export function memoryWriteSnapshot(
  messages: readonly Message[],
  run: RunRecord,
  callId: string,
  name: string
): MemoryWritePolicy {
  const empty = { scopes: [] };
  const proposal = messages.findLastIndex(
    (message) =>
      message.role === 'assistant' &&
      message.content.some(
        (block) => block.type === 'tool-call' && block.id === callId && block.name === name
      )
  );
  if (proposal < 0) return empty;
  const input = messages.slice(0, proposal);
  const context = input.findLast(
    (message) => message.role === 'user' && message.source.kind === 'runtime-context'
  );
  if (!context) return empty;
  const { source, content } = context;
  if (
    source.kind !== 'runtime-context' ||
    source.form !== 'snapshot' ||
    content.length !== 1 ||
    content[0]?.type !== 'text' ||
    content[0].text !== joinContextSections(source.sections)
  )
    return empty;
  const section = source.sections.find(({ name }) => name === 'keeco-context:references');
  if (!section) return empty;
  const materials = (text: string | undefined) => {
    if (!text) return [];
    const parsed = parseResourceMemoryMaterials(JSON.parse(text));
    const principal = run.input.principal;
    if (
      principal?.subject.kind !== 'user' ||
      parsed.scope.userId !== principal.subject.id ||
      parsed.scope.tenantId !== run.tenantId ||
      parsed.scope.sessionId !== (run.input.sessionContext?.sessionId ?? null)
    )
      return [];
    return parsed.materials;
  };
  let scopes: MemoryWritePolicy['scopes'];
  let selected: ReturnType<typeof materials>;
  try {
    const { references } = readReferenceProjection({ runId: run.id }, section.text);
    const policy = references.find(({ id }) => id === 'keeco.memory-write-policy');
    if (!policy) return empty;
    scopes = memoryWritePolicySchema.parse(JSON.parse(policy.content)).scopes;
    selected = materials(references.find(({ id }) => id === 'keeco.core-memory')?.content);
  } catch {
    // Parser errors may quote the private material that failed validation.
    throw new CoreMemoryError('memory_invalid');
  }
  // A selected team memory can contain just one method. A full memory.read on
  // the same model-visible surface may supply the rest, never a receipt preview.
  const readName = name.replace(/memory\.write$/, 'memory.read');
  const reads = new Set<string>();
  let explicit: typeof selected = [];
  for (const message of input) {
    if (message.role === 'user' && message.source.kind === 'user') {
      reads.clear();
      explicit = [];
    }
    if (message.role === 'assistant')
      for (const block of message.content)
        if (block.type === 'tool-call') {
          if (block.name === readName) reads.add(block.id);
          else reads.delete(block.id);
        }
    if (message.role !== 'tool' || !reads.delete(message.toolCallId)) continue;
    const body = message.content[0];
    try {
      explicit =
        !message.isError && body?.type === 'text' ? materials(JSON.parse(body.text)?.text) : [];
    } catch {
      explicit = [];
    }
  }
  return {
    scopes: scopes.map(({ document, ...scope }) => {
      if (!document || !scope.enabled) return scope;
      // After a clearing write, the older body may still be in this turn's
      // read receipt. Require a fresh read before accepting a new document.
      if (
        !document.parts &&
        document.recordId &&
        explicit.some(
          ({ source }) =>
            source.id === document.recordId && source.revision !== String(document.revision)
        )
      )
        return scope;
      const complete = [selected, explicit].some(
        (items) =>
          items.filter(
            ({ source }) =>
              source.provider === 'keeco.memory' &&
              source.resourceType === scope.kind &&
              source.id === document.recordId &&
              source.revision === String(document.revision) &&
              isDocumentPart(source)
          ).length === document.parts
      );
      return complete ? { ...scope, document } : scope;
    })
  };
}
