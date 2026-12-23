import type { ConnectionInteractionView, ConnectionInteractionResponse } from '@keeco/contracts';
import { optionalContribution } from '@keeco/shared/pluginUI/discovery';
import { useMemo } from 'react';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import type { SessionConnectionRequiredCardProps } from '@keeco/shared/pluginUI/connections';
import type { SessionClient } from '../session/SessionAccess';
import { ConnectionPluginSetup } from '../session/SessionPluginSetup';
import { CONNECTION_REQUESTS_CLOCK_ANCHORS } from '../session/sessionApi';
import { collaborationActivities } from '../session/collaborationTasks';
import type { SessionItemView } from '../session/types';

type RequestOptions = {
  sessionId: string | null | undefined;
  runId: string | undefined;
  scopeKey: string | undefined;
  enabled: boolean;
  api: Pick<SessionClient, 'getSessionConnectionRequests' | 'respondConnectionRequest'>;
};
type SessionConnections = {
  connectionRequestSurface: { slot: 'session.connection-required'; id: string };
  useConnectionRequests(options: RequestOptions & { effectiveNowMs: typeof effectiveNowMs }): {
    requests: ConnectionInteractionView[];
    respond(
      request: ConnectionInteractionView,
      response: ConnectionInteractionResponse
    ): Promise<void>;
    refresh(): Promise<void>;
    refreshing: boolean;
    error: string;
    loading: boolean;
  };
};
const contribution = optionalContribution<SessionConnections>(
  'session.connections',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/session.connections.ts',
    { eager: true, import: 'default' }
  )
);

// A delegated run may still need a connection after its parent has finished.
export function useConnectionRunId(
  root: string | undefined,
  items: Record<string, SessionItemView> | undefined
) {
  return useMemo(
    () =>
      root ??
      (items &&
        collaborationActivities(Object.values(items)).find(
          (task) => task.state === 'dispatched' && task.runId
        )?.runId),
    [items, root]
  );
}

function effectiveNowMs(data: { serverNow?: string } | undefined): number {
  if (!data) return Date.now();
  const perfNow = typeof performance !== 'undefined' ? performance.now() : Date.now();
  let anchor = CONNECTION_REQUESTS_CLOCK_ANCHORS.get(data);
  if (!anchor) {
    const parsedServerNow = typeof data.serverNow === 'string' ? Date.parse(data.serverNow) : NaN;
    const baseNowMs = Number.isFinite(parsedServerNow) ? parsedServerNow : Date.now();
    anchor = { baseNowMs, perfAtMs: perfNow };
    CONNECTION_REQUESTS_CLOCK_ANCHORS.set(data, anchor);
    return baseNowMs;
  }
  return anchor.baseNowMs + Math.max(0, perfNow - anchor.perfAtMs);
}

const useConnectionRequests = contribution?.useConnectionRequests ?? (() => undefined);
export function useSessionConnectionRequests(options: RequestOptions) {
  return useConnectionRequests({ ...options, effectiveNowMs });
}

export function ConnectionRequestSurface({
  connection
}: {
  connection: SessionConnectionRequiredCardProps;
}) {
  if (!contribution) return null;
  const { slot, id } = contribution.connectionRequestSurface;
  return (
    <ConnectionPluginSetup request={connection.request}>
      {(pluginStep) => (
        <PluginSurface slot={slot} id={id} connection={{ ...connection, pluginStep }} />
      )}
    </ConnectionPluginSetup>
  );
}
