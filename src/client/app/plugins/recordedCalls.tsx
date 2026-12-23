import { createContext } from 'react';
import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import type { CallSummary, RecordedCallProvider } from '@keeco/shared/pluginUI/recordedCall';
import { approvalResultStatus } from '../genui/approvalPresentation';
import { hasPendingApproval, presentCall, record } from '../session/callPresentation';
import type { SessionItemView } from '../session/types';

const providers = discoverContributions<RecordedCallProvider>(
  'session.recordedCall',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.recordedCall.ts',
    { eager: true, import: 'default' }
  )
);
function recordedReview(tool: unknown) {
  if (typeof tool !== 'string') return;
  for (const provider of providers) {
    const review = provider(tool);
    if (review) return review;
  }
}

// Read-only presentation remains available in history without mounting an interactive plugin.
export const CallSummaries = createContext<ReadonlyMap<string, CallSummary> | null>(null);

export function callSummary(item: SessionItemView, language: string) {
  if (item.kind !== 'call') return;
  const payload = record(item.payload);
  const tool = payload?.tool;
  const present = recordedReview(tool)?.summary;
  if (
    !present ||
    typeof tool !== 'string' ||
    payload?.externalActivity ||
    hasPendingApproval(payload)
  )
    return;
  const view = presentCall(payload, language);
  return present({
    tool,
    input: view.input,
    approval: approvalResultStatus(payload),
    status: view.status,
    output: record(view.callResult),
    truncated: !!view.truncated,
    result: view.callResult
  });
}

export function RecordedCallDetail({ tool, result }: { tool: unknown; result: unknown }) {
  const View = recordedReview(tool)?.expanded;
  return View ? <View result={result} /> : null;
}
