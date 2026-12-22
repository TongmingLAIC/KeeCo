import { createContext } from 'react';
import type { CallSummary } from '@keeco/plugins/system-shared/reviews';
import { recordedReview, deviceApproval, deviceOutcome } from '../genui/deviceApproval';
import { approvalResultStatus } from '../genui/approvalPresentation';
import { hasPendingApproval, presentCall, record } from '../session/callPresentation';
import type { SessionItemView } from '../session/types';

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
    device: deviceApproval(tool, view.input)?.device,
    approval: approvalResultStatus(payload),
    status: view.status,
    output: record(view.callResult),
    truncated: !!view.truncated,
    outcome: () => deviceOutcome(tool, view.callResult)
  });
}

export function RecordedCallDetail({ tool, result }: { tool: unknown; result: unknown }) {
  const View = recordedReview(tool)?.expanded;
  return View ? <View result={result} /> : null;
}
