import contributions from './bindings/context.selection.js';

export interface ReferenceSelectionScope {
  sessionId: string;
  tenantId: string;
  userId: string;
}
export interface ContextSelection {
  id: string;
  candidates(
    content: string,
    scope: ReferenceSelectionScope
  ): readonly { index: number; text: string }[];
}

const providers = new Map<string, ContextSelection>();
const selectors: readonly ContextSelection[] = contributions;
for (const selector of selectors) {
  if (!/^[\w.-]+$/.test(selector.id) || providers.has(selector.id))
    throw new Error('Invalid or duplicate reference selector: ' + selector.id);
  providers.set(selector.id, selector);
}

export function referenceChoices(
  references: readonly { id: string; content: string }[],
  scope: ReferenceSelectionScope
) {
  for (const [id, selector] of providers) {
    const matching = references.filter((ref) => ref.id === id);
    if (matching.length !== 1 || !matching[0]?.content) continue;
    const entries = selector
      .candidates(matching[0].content, scope)
      .filter(({ text, index }) => Number.isSafeInteger(index) && index >= 0 && text.trim())
      .slice(0, 8)
      .map(({ text, index }) => ({ index, text: text.slice(0, 480) }));
    if (entries.length >= 2) return { id, entries };
  }
}
