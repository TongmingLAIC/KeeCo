import { Service, type Context, type Plugin } from '@keeco/cordis';
import { StrategyRegistry, type RuntimeStrategy, type StrategyPin } from '@keeco/harness';

/** Proposals never write memory. The original owner commits the reviewed text with a revision. */
export type MemoryOrganizer = RuntimeStrategy<{ text: string }, string>;
export const defaultMemoryOrganizer: MemoryOrganizer = {
  id: 'memory.organization',
  version: '1',
  evaluate({ text }) {
    // Only collapse immediately repeated prose paragraphs. Code, lists, tables and headings
    // retain their exact bytes. Even this conservative proposal requires user review.
    let fence = false;
    let previous = '';
    const parts: string[] = [];
    for (const part of text.split(/(\n\s*\n)/u)) {
      if (!part.trim()) {
        parts.push(part);
        continue;
      }
      const fenced = /(^|\n)\s*(```|~~~)/u.test(part);
      if (fenced) fence = (part.match(/(^|\n)\s*(```|~~~)/gu)?.length ?? 0) % 2 ? !fence : fence;
      const prose = !fence && !fenced && !/(^|\n)\s*(?:[#>|*+-]|\d+[.)]| {4}|\t)/u.test(part);
      const duplicate = prose && part === previous;
      previous = prose ? part : '';
      if (duplicate) {
        if (parts.at(-1)?.trim() === '') parts.pop();
      } else parts.push(part);
    }
    return parts.join('');
  }
};
export class MemoryOrganizationService extends Service {
  private readonly strategies: StrategyRegistry<{ text: string }, string>;
  constructor(ctx: Context) {
    super(ctx, 'memoryOrganization');
    this.strategies = new StrategyRegistry(ctx);
    this.strategies.register(defaultMemoryOrganizer);
  }
  register(strategy: MemoryOrganizer) {
    return this.strategies.register(strategy, this.ctx);
  }
  async propose(text: string, signal: AbortSignal, pin: StrategyPin = defaultMemoryOrganizer) {
    const result = await this.strategies.evaluate(pin, { text }, signal);
    if (typeof result.value !== 'string' || result.value.length > 1_000_000)
      throw new Error('memory_organization_invalid');
    return {
      proposed: { text: result.value },
      strategy: { id: result.receipt.id, version: result.receipt.version },
      changed: text !== result.value
    };
  }
}
export const memoryOrganizationPlugin: Plugin.Object = {
  name: 'memory-organization',
  apply(ctx) {
    new MemoryOrganizationService(ctx);
  }
};
