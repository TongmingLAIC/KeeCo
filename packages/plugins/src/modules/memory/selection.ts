import {
  activeSkillContexts,
  skillContextContributors,
  type RecallSignals
} from '../../composition/skill-context.js';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import type { Plugin } from '@keeco/cordis';
import type {
  AgentContextContributor,
  AgentContextService,
  AgentReferenceRequest
} from '@keeco/agent-context';
import {
  renderReferenceContent,
  ReferenceMaterialChangedError
} from '@keeco/agent-runtime/portable';
import {
  contextPolicyPlugin,
  LINKEEMEM_RECALL,
  PRIORITIZED_RECALL,
  sealModelDispatchInput,
  startHarnessTiming,
  type ContextPolicyService,
  type StrategyPin
} from '@keeco/harness';
import {
  parseResourceMemoryMaterials,
  memoryMaterialDigest,
  type ResourceMemoryMaterials
} from '@keeco/memory/portable';
import { readAgentMemory, type AgentMemorySource, type AgentMemoryContexts } from './context.js';
import {
  collaborationMethod,
  collaborationInstructions,
  personalRecall
} from './personal-recall.js';
export { hasSkillContext, memorySkillContinuity } from '../../composition/skill-context.js';

export interface MemorySelectionOptions {
  readonly memory: AgentMemorySource | (() => AgentMemorySource | null);
  readonly contexts?: AgentMemoryContexts;
  /** UTF-8 budget for selected original text. */
  readonly maxBytes?: number;
  /** UTF-8 budget for the complete model-facing memory reference. */
  readonly maxReferenceBytes?: number;
  readonly policy?: StrategyPin;
  /** Trusted host derives task intent; memory storage remains independent of the run ledger. */
  readonly queryFor?: (request: AgentReferenceRequest) => Promise<string | RecallSignals>;
}
const keyOf = (source: { provider: string; resourceType: string; id: string; part: string }) =>
  JSON.stringify([source.provider, source.resourceType, source.id, source.part]);
const sourceDigest = (value: unknown) =>
  sealModelDispatchInput({ memorySources: value }).requestDigest;

const DEFAULT_MEMORY_BYTES = 16_384;
const MEMORY_SOURCE = { id: 'keeco.core-memory', version: '5' };

export const memoryPreferenceInstructions = {
  name: 'keeco-collaboration-style',
  source: MEMORY_SOURCE,
  choices: collaborationInstructions,
  select(content: string) {
    const memory = parseResourceMemoryMaterials(JSON.parse(content));
    if (memory.selection) return collaborationMethod(memory.materials, memory.selection.variant);
  }
} as const;

// Measure the actual user-role reference, including the escaped inner JSON and its digest.
function referenceBytes(content: string): number {
  return utf8ByteLength(
    renderReferenceContent({ ...MEMORY_SOURCE, content, digest: memoryMaterialDigest(content) })
  );
}

type SelectionTrace = NonNullable<ResourceMemoryMaterials['selection']>;
function emptyMemoryReference(
  memory: ResourceMemoryMaterials,
  trace: Omit<SelectionTrace, 'materials'>,
  omittedMaterialCount: number
) {
  return {
    ...memory,
    materials: [] as ResourceMemoryMaterials['materials'][number][],
    selection: {
      ...trace,
      materials: [] as SelectionTrace['materials'][number][],
      omittedMaterialCount
    }
  };
}

function boundedMemoryReference(
  memory: ResourceMemoryMaterials,
  trace: SelectionTrace & { maxBytes: number },
  rankedKeys: readonly string[],
  limit: number
): string | null {
  const selected = new Set(
    trace.materials.filter((entry) => entry.disposition === 'selected').map((entry) => entry.key)
  );
  const complete = JSON.stringify({
    ...memory,
    materials: memory.materials.filter((item) => selected.has(keyOf(item.source))),
    selection: trace
  });
  if (complete.length <= limit && referenceBytes(complete) <= limit) return complete;

  // The source digest still binds every candidate. Keep receipts for admitted
  // material and the omission count when the full diagnostic list cannot fit.
  const entries = new Map(trace.materials.map((entry) => [entry.key, entry]));
  const candidates = new Map(memory.materials.map((item) => [keyOf(item.source), item]));
  const compact = emptyMemoryReference(memory, trace, trace.materials.length);
  let bytes = referenceBytes(JSON.stringify(compact));
  if (bytes > limit) return null;
  let textBytes = 0;
  const kept = new Set<string>();
  const escapedBytes = (value: unknown) =>
    utf8ByteLength(JSON.stringify(JSON.stringify(value))) - 2;
  for (const key of rankedKeys) {
    const material = candidates.get(key)!;
    const size = utf8ByteLength(material.text);
    if (textBytes + size > trace.maxBytes) continue;
    const entry = { ...entries.get(key)!, disposition: 'selected' as const };
    const cost = escapedBytes(material) + escapedBytes(entry) + (kept.size ? 2 : 0);
    if (bytes + cost > limit) continue;
    kept.add(key);
    textBytes += size;
    bytes += cost;
  }
  compact.materials = memory.materials.filter((item) => kept.has(keyOf(item.source)));
  compact.selection.materials = trace.materials
    .filter((entry) => kept.has(entry.key))
    .map((entry) => ({ ...entry, disposition: 'selected' }));
  compact.selection.omittedMaterialCount -= kept.size;
  return JSON.stringify(compact);
}

function recallFor(options: MemorySelectionOptions) {
  const resolve = async (request: AgentReferenceRequest) => {
    const memory = typeof options.memory === 'function' ? options.memory() : options.memory;
    const text = memory ? await readAgentMemory(memory, request, options.contexts) : null;
    const source = text === null ? null : parseResourceMemoryMaterials(JSON.parse(text));
    const intent = (await options.queryFor?.(request)) ?? '';
    const signals = typeof intent === 'string' ? { prompt: intent, previous: [] } : intent;
    const contexts = await activeSkillContexts(signals);
    const plan = personalRecall(source?.materials ?? [], signals, contexts);
    return { source, intent, query: signals.prompt, ...plan };
  };
  // Share only a concurrent read of the same assembly. Dispatch must open a fresh authorization snapshot.
  const pending = new WeakMap<AbortSignal, { key: string; read: ReturnType<typeof resolve> }>();
  return (request: AgentReferenceRequest) => {
    const { signal, ...facts } = request;
    if (!signal || !options.queryFor) return resolve(request);
    const key = sourceDigest(facts);
    const existing = pending.get(signal);
    if (existing?.key === key) return existing.read;
    const read = resolve(request).finally(() => {
      if (pending.get(signal)?.read === read) pending.delete(signal);
    });
    pending.set(signal, { key, read });
    return read;
  };
}

/** Selection reads through the original owner on both assembly and dispatch.
 * The trace belongs to the authorized reference snapshot, not a second memory store. */
export function selectingMemoryContributor(
  selection: Pick<ContextPolicyService, 'select'>,
  options: MemorySelectionOptions,
  recall = recallFor(options)
): AgentContextContributor {
  const maxBytes = options.maxBytes ?? DEFAULT_MEMORY_BYTES;
  const maxReferenceBytes = options.maxReferenceBytes ?? DEFAULT_MEMORY_BYTES;
  if (!Number.isSafeInteger(maxReferenceBytes) || maxReferenceBytes < 0)
    throw new Error('core_memory_reference_budget_invalid');
  const configured = options.policy && Object.freeze({ ...options.policy });
  const read = async (request: AgentReferenceRequest) => {
    const { source, intent, query, items, priority, variant } = await recall(request);
    if (!source || !items.length) return null;
    const policy =
      configured ??
      (priority.length || items.some((m) => m.source.part === 'entry')
        ? PRIORITIZED_RECALL
        : LINKEEMEM_RECALL);
    const materials = items.map((m) => ({
      key: keyOf(m.source),
      revision: m.source.revision,
      digest: m.source.digest,
      text: m.text,
      ...(priority.includes(m) ? { priority: priority.length - priority.indexOf(m) } : {})
    }));
    return {
      memory: { ...source, materials: items },
      policy,
      variant,
      queryDigest: sourceDigest(intent),
      input: { query, materials, maxBytes }
    };
  };
  return {
    ...MEMORY_SOURCE,
    order: -100,
    omitOnRetrievalTimeout: true,
    async contribute(request) {
      const result = await read(request);
      if (!result) return null;
      const { memory: original, policy, input } = result;
      const endSelect = startHarnessTiming('memory.select');
      let chosen;
      try {
        chosen = await selection.select(
          input,
          request.signal ?? new AbortController().signal,
          policy
        );
      } finally {
        endSelect?.();
      }
      const endAssemble = startHarnessTiming('memory.assemble');
      try {
        // Rank governs admission. The retained materials keep their original source order.
        return boundedMemoryReference(
          original,
          {
            policy,
            inputDigest: chosen.receipt.inputDigest,
            sourceDigest: sourceDigest(original),
            variant: result.variant,
            queryDigest: result.queryDigest,
            maxBytes,
            materials: chosen.materials
          },
          chosen.ranked ?? chosen.selected,
          maxReferenceBytes
        );
      } finally {
        endAssemble?.();
      }
    },
    async validate(request, content) {
      const result = await read(request);
      const endValidate = startHarnessTiming('memory.validate');
      try {
        if (!content) {
          if (!result) return;
          const { memory: current, policy } = result;
          // Reassemble newly available memory only if the smallest receipt fits.
          // All three strategy digests have the same encoded size.
          const digest = sourceDigest(null);
          const empty = emptyMemoryReference(
            current,
            {
              policy,
              maxBytes,
              inputDigest: digest,
              sourceDigest: digest,
              variant: result.variant,
              queryDigest: digest
            },
            current.materials.length
          );
          if (referenceBytes(JSON.stringify(empty)) > maxReferenceBytes) return;
          throw new ReferenceMaterialChangedError(
            MEMORY_SOURCE.id,
            'core_memory_selection_changed'
          );
        }
        if (referenceBytes(content) > maxReferenceBytes)
          throw new ReferenceMaterialChangedError(
            MEMORY_SOURCE.id,
            'core_memory_reference_budget_changed'
          );
        const previous = parseResourceMemoryMaterials(JSON.parse(content));
        const trace = previous.selection;
        if (!result)
          throw new ReferenceMaterialChangedError(
            MEMORY_SOURCE.id,
            'core_memory_selection_changed'
          );
        const { memory: current, policy, input } = result;
        if (
          !trace ||
          trace.sourceDigest !== sourceDigest(current) ||
          trace.queryDigest !== result.queryDigest ||
          trace.variant !== result.variant ||
          trace.policy.id !== policy.id ||
          trace.policy.version !== policy.version ||
          trace.maxBytes !== maxBytes
        )
          throw new ReferenceMaterialChangedError(
            'keeco.core-memory',
            'core_memory_selection_changed'
          );
        // Do not rerun a paid/nondeterministic selector during dispatch validation.
        const selected = new Set(
          trace.materials.filter((m) => m.disposition === 'selected').map((m) => m.key)
        );
        const expected = current.materials.filter((m) => selected.has(keyOf(m.source)));
        const { materials } = input;
        if (
          expected.reduce((sum, m) => sum + utf8ByteLength(m.text), 0) > maxBytes ||
          trace.inputDigest !== sealModelDispatchInput({ strategyInput: input }).requestDigest
        )
          throw new Error('core_memory_selection_invalid');
        const sourceByKey = new Map(materials.map((m) => [m.key, m]));
        if (
          selected.size !== expected.length ||
          trace.materials.length + (trace.omittedMaterialCount ?? 0) !== current.materials.length ||
          (trace.omittedMaterialCount !== undefined && selected.size !== trace.materials.length) ||
          new Set(trace.materials.map((m) => m.key)).size !== trace.materials.length ||
          trace.materials.some((entry) => {
            const source = sourceByKey.get(entry.key);
            return !source || entry.revision !== source.revision || entry.digest !== source.digest;
          })
        )
          throw new Error('core_memory_selection_invalid');
        if (
          sourceDigest(previous.materials) !== sourceDigest(expected) ||
          sourceDigest(previous.scope) !== sourceDigest(current.scope)
        )
          throw new Error('core_memory_selection_invalid');
        request.signal?.throwIfAborted();
      } finally {
        endValidate?.();
      }
    }
  };
}

export function createMemoryContextPlugin(
  options: MemorySelectionOptions & {
    readonly composer: Pick<AgentContextService, 'addContributor'>;
  }
): Plugin.Object {
  return {
    name: 'memory-context',
    async apply(ctx) {
      if (!ctx.get('contextPolicy')) await ctx.plugin(contextPolicyPlugin);
      await ctx.inject(['contextPolicy'], (scope) => {
        const selection = scope.contextPolicy;
        const recall = recallFor(options);
        if (options.queryFor) {
          for (const contributor of skillContextContributors(recall)) {
            scope.effect(
              () => options.composer.addContributor(contributor),
              'memory-context:skill-references'
            );
          }
        }
        scope.effect(
          () =>
            options.composer.addContributor(selectingMemoryContributor(selection, options, recall)),
          'memory-context:selection'
        );
      });
    }
  };
}
