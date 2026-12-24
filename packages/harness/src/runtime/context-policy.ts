import { recallDocuments } from '@keeco/linkeemem';
import { utf8ByteLength } from '@keeco/contracts/utf8';
import { Service, type Context, type Plugin } from '@keeco/cordis';
import {
  StrategyRegistry,
  strategySnapshot,
  type RuntimeStrategy,
  type StrategyPin,
  type StrategyReceipt
} from './strategy.js';
import type { Session } from './session.js';

export interface ContextMaterialCandidate {
  /** Caller-owned source locator, not a new entity. */
  readonly key: string;
  readonly revision: string;
  readonly digest: string;
  readonly text: string;
  readonly required?: boolean;
  readonly priority?: number;
}
export interface ContextSelectionInput {
  readonly query: string;
  readonly materials: readonly ContextMaterialCandidate[];
  /** Serialized envelope is budgeted by the caller separately. Never presented as exact tokens. */
  readonly maxBytes: number;
}
export interface ContextSelection {
  readonly receipt: StrategyReceipt;
  /** All policy-approved candidates in rank order, before applying the text budget. */
  readonly ranked?: readonly string[];
  readonly selected: readonly string[];
  readonly bytes: number;
  readonly materials: readonly {
    key: string;
    revision: string;
    digest: string;
    disposition: 'selected' | 'budget' | 'policy';
  }[];
}
export interface NativeCompactionResult {
  policy?: StrategyReceipt;
  /** Advisory failures suppress duplicate summary charges only for this exact input. */
  failedAttemptDigest?: string;
  sourceDigest: string;
  sourceBytes: number;
  projectedSourceBytes: number;
  receiptIndexBytes: number;
  summaryLimitBytes: number;
  summaryBytes: number;
  replacementBytes: number | null;
  parts: number;
  completedParts: number;
  elapsedMs: number;
  auditRequestIds: string[];
  reason:
    | 'committed'
    | 'pruned'
    | 'mandatory_receipts'
    | 'history_budget'
    | 'too_many_parts'
    | 'insufficient_reduction'
    | 'empty_summary'
    | 'oversized_summary'
    | 'unexpected_tools'
    | 'timeout'
    | 'provider_failure'
    | 'source_changed'
    | 'input_too_large'
    | 'budget_refused';
}

export interface ContextPressure {
  readonly estimatedInputTokens: number;
  readonly availableInputTokens: number;
  readonly recovery: boolean;
}
export type ContextReduction = 'none' | 'prune' | 'prune-then-summarize' | 'summarize';

/** The headroom is relative to input capacity after reserving the model output. */
export function contextSummaryThreshold(availableInputTokens: number): number {
  return Math.ceil(availableInputTokens * 0.8);
}
export const DEFAULT_CONTEXT_SELECTION: StrategyPin = Object.freeze({
  id: 'context.relevance',
  version: '1'
});
export const LINKEEMEM_RECALL: StrategyPin = Object.freeze({
  id: 'linkeemem.lexical',
  version: '56f22f2'
});
export const PRIORITIZED_RECALL: StrategyPin = Object.freeze({
  id: 'linkeemem.prioritized',
  version: '1'
});
export const DEFAULT_CONTEXT_REDUCTION: StrategyPin = Object.freeze({
  id: 'context.pressure',
  version: '2'
});
export interface ContextPolicyBinding {
  readonly selection: StrategyPin;
  readonly reduction: StrategyPin;
}
function validateBinding(binding: ContextPolicyBinding) {
  for (const pin of [binding.selection, binding.reduction])
    if (
      !pin ||
      ![pin.id, pin.version].every(
        (value) => typeof value === 'string' && value.trim().length > 0 && value.length <= 256
      )
    )
      throw new Error('context_policy_invalid_binding');
}
declare module './session.js' {
  interface SessionEventMap {
    'context-policy/bound': ContextPolicyBinding;
    'compaction/result': NativeCompactionResult;
  }
}

export function contextSearchTerms(text: string): Set<string> {
  const normalized = text.slice(0, 65_536).toLocaleLowerCase();
  const words = normalized.match(/[\p{L}\p{N}_]+/gu) ?? [];
  return new Set(
    words.flatMap((word) => {
      if (!/[\p{Script=Han}]/u.test(word)) return [word];
      const chars = Array.from(word);
      return chars.length === 1
        ? chars
        : chars.slice(0, -1).map((c, index) => c + chars[index + 1]);
    })
  );
}
export const relevanceContextStrategy: RuntimeStrategy<ContextSelectionInput, readonly string[]> = {
  ...DEFAULT_CONTEXT_SELECTION,
  evaluate(input) {
    const query = contextSearchTerms(input.query.slice(0, 8192));
    return input.materials
      .map((material, index) => {
        const words = contextSearchTerms(material.text);
        const score = [...query].filter((word) => words.has(word)).length;
        return { material, index, score };
      })
      .sort(
        (a, b) =>
          Number(!!b.material.required) - Number(!!a.material.required) ||
          (b.material.priority ?? 0) - (a.material.priority ?? 0) ||
          b.score - a.score ||
          a.index - b.index
      )
      .map(({ material }) => material.key);
  }
};
export const legacyPressureStrategy: RuntimeStrategy<ContextPressure, ContextReduction> = {
  id: DEFAULT_CONTEXT_REDUCTION.id,
  version: '1',
  evaluate: (input) =>
    input.recovery
      ? 'summarize'
      : input.estimatedInputTokens >= input.availableInputTokens * 0.65
        ? 'prune-then-summarize'
        : 'none'
};

/** The one pressure rule: every reducer of model context decides with it. */
export function contextReductionFor(input: Readonly<ContextPressure>): ContextReduction {
  return input.recovery
    ? 'summarize'
    : input.estimatedInputTokens >= contextSummaryThreshold(input.availableInputTokens)
      ? 'prune-then-summarize'
      : input.estimatedInputTokens >= input.availableInputTokens * 0.65
        ? 'prune'
        : 'none';
}

export const pressureContextStrategy: RuntimeStrategy<ContextPressure, ContextReduction> = {
  ...DEFAULT_CONTEXT_REDUCTION,
  evaluate: contextReductionFor
};

declare module '@keeco/cordis' {
  interface Context {
    contextPolicy: ContextPolicyService;
  }
}

/** Selection never fetches data, changes source text, or grants resource access. */
export class ContextPolicyService extends Service {
  private readonly overrides: ContextPolicyBinding[] = [];
  private readonly selections: StrategyRegistry<ContextSelectionInput, readonly string[]>;
  private readonly reductions: StrategyRegistry<ContextPressure, ContextReduction>;
  constructor(ctx: Context) {
    super(ctx, 'contextPolicy');
    this.selections = new StrategyRegistry(ctx);
    this.reductions = new StrategyRegistry(ctx);
  }
  registerSelection(strategy: RuntimeStrategy<ContextSelectionInput, readonly string[]>) {
    return this.selections.register(strategy, this.ctx);
  }
  registerReduction(strategy: RuntimeStrategy<ContextPressure, ContextReduction>) {
    return this.reductions.register(strategy, this.ctx);
  }
  /** New sessions resolve current configuration; a replay keeps its exact version. */
  configure(binding: ContextPolicyBinding): () => void {
    const stable = strategySnapshot(binding);
    validateBinding(stable);
    this.overrides.push(stable);
    return this.ctx.effect(
      () => () => {
        const index = this.overrides.indexOf(stable);
        if (index >= 0) this.overrides.splice(index, 1);
      },
      'context-policy:configuration'
    );
  }
  binding(session: Session): ContextPolicyBinding {
    const records = session
      .workingEvents()
      .filter((event) => event.type === 'context-policy/bound');
    if (records.length > 1) throw new Error('context_policy_duplicate_binding');
    const recorded = records[0];
    if (recorded?.type === 'context-policy/bound') {
      validateBinding(recorded.data);
      return strategySnapshot(recorded.data);
    }
    const binding = this.overrides.at(-1) ?? {
      selection: DEFAULT_CONTEXT_SELECTION,
      reduction: DEFAULT_CONTEXT_REDUCTION
    };
    session.append('context-policy/bound', binding);
    return strategySnapshot(binding);
  }
  async bind(session: Session): Promise<ContextPolicyBinding> {
    const binding = this.binding(session);
    // A host with persistence must commit the pin before a strategy can call a model.
    await this.ctx.get('sessions')?.flush(session);
    return binding;
  }
  async select(
    input: ContextSelectionInput,
    signal: AbortSignal,
    pin = DEFAULT_CONTEXT_SELECTION
  ): Promise<ContextSelection> {
    const stable = strategySnapshot(input);
    if (
      !Number.isSafeInteger(stable.maxBytes) ||
      stable.maxBytes < 0 ||
      typeof stable.query !== 'string'
    )
      throw new Error('context_selection_invalid_budget');
    const candidates = new Map(stable.materials.map((material) => [material.key, material]));
    if (
      candidates.size !== stable.materials.length ||
      stable.materials.some(
        (m) =>
          !m.key ||
          !m.revision ||
          !m.digest ||
          typeof m.text !== 'string' ||
          (m.required !== undefined && typeof m.required !== 'boolean') ||
          (m.priority !== undefined && !Number.isFinite(m.priority))
      )
    )
      throw new Error('context_selection_invalid_material');
    const required = stable.materials.filter((m) => m.required);
    if (required.reduce((sum, m) => sum + utf8ByteLength(m.text), 0) > stable.maxBytes)
      throw new Error('context_selection_required_budget');
    const { value, receipt } = await this.selections.evaluate(pin, stable, signal);
    if (
      !Array.isArray(value) ||
      new Set(value).size !== value.length ||
      value.some((key) => !candidates.has(key)) ||
      required.some((m) => !value.includes(m.key))
    )
      throw new Error('context_selection_invalid_result');
    // Required material consumes capacity first even if a strategy ranks it last.
    const selected = new Set(required.map((m) => m.key));
    let bytes = required.reduce((sum, m) => sum + utf8ByteLength(m.text), 0);
    for (const key of value) {
      if (selected.has(key)) continue;
      const size = utf8ByteLength(candidates.get(key)!.text);
      if (bytes + size <= stable.maxBytes) {
        selected.add(key);
        bytes += size;
      }
    }
    return strategySnapshot({
      receipt,
      ranked: value,
      selected: value.filter((key) => selected.has(key)),
      bytes,
      materials: stable.materials.map(({ key, revision, digest }) => ({
        key,
        revision,
        digest,
        disposition: selected.has(key)
          ? ('selected' as const)
          : value.includes(key)
            ? ('budget' as const)
            : ('policy' as const)
      }))
    });
  }
  async reduction(input: ContextPressure, signal: AbortSignal, pin = DEFAULT_CONTEXT_REDUCTION) {
    if (
      !Number.isFinite(input.estimatedInputTokens) ||
      input.estimatedInputTokens < 0 ||
      !Number.isFinite(input.availableInputTokens) ||
      input.availableInputTokens <= 0 ||
      typeof input.recovery !== 'boolean'
    )
      throw new Error('context_pressure_invalid');
    const result = await this.reductions.evaluate(pin, input, signal);
    if (
      !['none', 'prune', 'prune-then-summarize', 'summarize'].includes(result.value) ||
      (input.recovery && result.value !== 'summarize')
    )
      throw new Error('context_reduction_invalid_result');
    return result;
  }
}

export const contextPolicyPlugin: Plugin.Object = {
  name: 'context-policy',
  apply(ctx) {
    const service = new ContextPolicyService(ctx);
    service.registerSelection(relevanceContextStrategy);
    service.registerSelection({
      ...LINKEEMEM_RECALL,
      evaluate: ({ query, materials }) => recallDocuments(query, materials)
    });
    service.registerSelection({
      ...PRIORITIZED_RECALL,
      async evaluate({ query, materials }) {
        const ranked = await recallDocuments([...contextSearchTerms(query)].join(' '), materials);
        const preferred = materials
          .filter((m) => (m.priority ?? 0) > 0)
          .sort((a, b) => b.priority! - a.priority!)
          .map((m) => m.key);
        return [...new Set([...preferred, ...ranked])].slice(0, ranked.length);
      }
    });
    service.registerReduction(legacyPressureStrategy);
    service.registerReduction(pressureContextStrategy);
  }
};

export function createContextSelectionPlugin(
  strategy: RuntimeStrategy<ContextSelectionInput, readonly string[]>
): Plugin.Object {
  return {
    name: `context-selection:${strategy.id}:${strategy.version}`,
    inject: ['contextPolicy'],
    apply(ctx) {
      ctx.contextPolicy.registerSelection(strategy);
    }
  };
}
export function createContextReductionPlugin(
  strategy: RuntimeStrategy<ContextPressure, ContextReduction>
): Plugin.Object {
  return {
    name: `context-reduction:${strategy.id}:${strategy.version}`,
    inject: ['contextPolicy'],
    apply(ctx) {
      ctx.contextPolicy.registerReduction(strategy);
    }
  };
}
