import type { ApprovalHistoryIndex } from '@keeco/shared/pluginUI/timelinePresentation';
import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import type { CallPresentation, ToolMetadata } from '@keeco/shared/pluginUI/callPresentation';

const approvalIndexes = discoverContributions<() => ApprovalHistoryIndex>(
  'session.approvalIndex',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.approvalIndex.ts',
    { eager: true, import: 'default' }
  )
);
export const createApprovalIndexes = () => approvalIndexes.map((factory) => factory());

const presentations = discoverContributions<CallPresentation>(
  'session.calls',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.calls.ts',
    { eager: true, import: 'default' }
  )
);
const metadata = new Map<string, ToolMetadata>();
for (const presenter of presentations) {
  for (const [tool, entry] of Object.entries(presenter.tools ?? {})) {
    if (metadata.has(tool)) throw new Error('Duplicate call presentation: ' + tool);
    metadata.set(tool, entry);
  }
}
export const toolMetadata = (identity: string) => metadata.get(identity);

function first<Args extends unknown[], Value>(
  select: (plugin: CallPresentation) => ((...args: Args) => Value | undefined) | undefined
) {
  const handlers = presentations.flatMap((plugin) => select(plugin) ?? []);
  return (...args: Args) => {
    for (const invoke of handlers) {
      const result = invoke(...args);
      if (result !== undefined) return result;
    }
  };
}

export const callPresenters = {
  mcpAlias: first((plugin) => plugin.mcpAlias),
  provider: first((plugin) => plugin.provider),
  operation: first((plugin) => plugin.operation),
  category: first((plugin) => plugin.category),
  fallback: first((plugin) => plugin.fallback),
  activityNotice: first((plugin) => plugin.activityNotice),
  status: first((plugin) => plugin.status),
  safeInput: first((plugin) => plugin.safeInput),
  outcome: first((plugin) => plugin.outcome),
  failure: first((plugin) => plugin.failure)
};
