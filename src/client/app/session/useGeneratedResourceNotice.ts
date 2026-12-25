import { useSessionApi } from './SessionAccess';
import { useEffect, useRef } from 'react';
import type { GeneratedResourceNotice } from '@keeco/shared/pluginUI/sessionResources';
import { generatedNotice } from '../plugins/sessionResources';
import type { SessionViewState } from './sessionReducer';
import type { SessionItemView } from './types';

/** Newly produced resources announce themselves without opening a tab. */
export function useGeneratedResourceNotice({
  sessionId,
  scope,
  state,
  artifacts,
  isCurrent,
  onGenerated
}: {
  sessionId?: string;
  scope: string;
  state: SessionViewState;
  artifacts: SessionItemView[];
  isCurrent: () => boolean;
  onGenerated: (notice: GeneratedResourceNotice) => void;
}) {
  const { describeSessionResource } = useSessionApi();

  const visit = useRef<{ scope: string; head: number; seen: Set<string> } | undefined>(undefined);
  const latest = useRef({ scope, state, onGenerated });
  latest.current = { scope, state, onGenerated };
  useEffect(() => {
    if (visit.current?.scope !== scope) visit.current = undefined;
    if (!sessionId || state.session?.id !== sessionId || state.status !== 'ready') return;
    if (state.connection === 'revoked') return;
    // The initial event head also covers older items fetched later by pagination.
    const baseline = (visit.current ??= { scope, head: state.eventHead, seen: new Set() });
    for (const item of artifacts) {
      const payload = item.payload as {
        resourceId?: string;
        versionRef?: string;
        firstSeq?: string;
      } | null;
      if (!payload?.resourceId || !payload.versionRef || baseline.seen.has(payload.resourceId))
        continue;
      baseline.seen.add(payload.resourceId);
      const firstSeq = Number(payload.firstSeq);
      if (!Number.isSafeInteger(firstSeq) || firstSeq <= baseline.head) continue;
      void describeSessionResource(sessionId, payload.resourceId, payload.versionRef)
        .then((description) => {
          if (
            !isCurrent() ||
            latest.current.scope !== scope ||
            latest.current.state.connection === 'revoked'
          )
            return;
          const notice = generatedNotice(description);
          if (notice) latest.current.onGenerated(notice);
        })
        .catch(() => {
          // A failed automatic preview leaves the timeline's manual open available.
        });
    }
  }, [sessionId, scope, state, artifacts, isCurrent]);
}
