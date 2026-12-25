import type { SessionItemView } from '@keeco/contracts';
import { sessionPresentations } from './sessionPresentations';
import { record } from '@keeco/shared/pluginUI/callValues';
import type { RecordedTool } from '@keeco/shared/pluginUI/recordedTool';

export function createRecordedTools(contributions: readonly RecordedTool[]) {
  const tools = new Map<string, RecordedTool>();
  for (const contribution of contributions) {
    for (const tool of contribution.tools) {
      if (tools.has(tool)) throw new Error('Duplicate recorded tool: ' + tool);
      tools.set(tool, contribution);
    }
  }
  const owner = (tool: unknown) => (typeof tool === 'string' ? tools.get(tool) : undefined);
  const first = (read: (contribution: RecordedTool) => string | undefined) => {
    for (const contribution of contributions) {
      const result = read(contribution);
      if (result !== undefined) return result;
    }
  };
  return {
    owner,
    targetName: (item: SessionItemView, items: readonly SessionItemView[]) =>
      owner(record(item.payload)?.tool)?.targetName?.(item, items),
    fileVersion: (item: SessionItemView) => owner(record(item.payload)?.tool)?.fileVersion?.(item),
    providerName: (name?: string) => first((entry) => entry.providerName?.(name)),
    sourceLabel: (kind: string) => first((entry) => entry.sourceLabel?.(kind)),
    failure: (message: string, code?: string) => first((entry) => entry.failure?.(message, code)),
    messageLabels(items: readonly SessionItemView[]) {
      const labels = new Map<string, string>();
      for (const item of items) {
        if (item.kind !== 'call') continue;
        const payload = record(item.payload);
        if (!payload?.sourceModelCallId || payload.status !== 'succeeded') continue;
        const label = owner(payload.tool)?.messageLabel?.(payload);
        if (label) labels.set(JSON.stringify([payload.runId, payload.sourceModelCallId]), label);
      }
      return labels;
    }
  };
}

// History can outlive an installation. Only read-only presenters belong here.
export const recordedTools = createRecordedTools(
  sessionPresentations.flatMap((plugin) => plugin.tools ?? [])
);
