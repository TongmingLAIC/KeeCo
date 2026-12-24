import type { SessionCallActions } from '../plugins/useSessionResources';
import type { SessionCallOwner } from '@keeco/client-ui';
import { SlotOutlet } from '@keeco/components/advanced/PluginSurface';
import { presentCall, record } from './callPresentation';
import type { SessionItemView } from './types';

/** Keep the latest receipt for each operation; historical calls remain in the transcript. */
export function latestStatusCalls(items: readonly SessionItemView[]): SessionCallOwner[] {
  const latest = new Map<string, SessionCallOwner>();
  for (const item of items) {
    if (item.kind !== 'call' || !item.sessionId) continue;
    const payload = record(item.payload) ?? {};
    const view = presentCall(item.payload);
    const installationId = record(record(view.technical)?.plugin)?.installationId;
    const owner: SessionCallOwner = {
      sessionId: item.sessionId,
      itemId: item.itemId,
      identity: view.identity,
      status: view.status,
      ...(typeof payload.runId === 'string' ? { runId: payload.runId } : {}),
      ...(typeof payload.callId === 'string' ? { callId: payload.callId } : {}),
      ...(typeof payload.tool === 'string' ? { tool: payload.tool } : {}),
      ...(typeof installationId === 'string' ? { installationId } : {}),
      ...(view.callResult != null ? { result: view.callResult } : {})
    };
    const key = JSON.stringify([owner.sessionId, owner.installationId, owner.tool, owner.identity]);
    latest.delete(key);
    latest.set(key, owner);
  }
  return [...latest.values()];
}

export default function SessionCallStatuses({
  calls,
  callActions
}: {
  calls: readonly SessionCallOwner[];
  callActions?: SessionCallActions;
}) {
  return (
    <>
      {calls.map((call) => (
        <SlotOutlet
          key={`${call.sessionId}:${call.itemId}`}
          name="session.call.status"
          owner={{ ...call, ...callActions }}
        />
      ))}
    </>
  );
}
