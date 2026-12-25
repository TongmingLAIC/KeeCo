import type { SessionProgressSource } from '@keeco/shared/pluginUI/sessionPanels';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionDocumentFile } from '@keeco/shared/pluginUI/sessionDocuments';

export type SessionProgressNotice = {
  key: string;
  title: string;
  detail: string;
  file?: SessionDocumentFile;
  /** Semantic reminder identity; ordinary progress/version changes do not qualify. */
  attentionKey?: string;
};

const dismissalKey = (scope: string) => `keeco:session-progress-dismissed:v1:${scope}`;
function readDismissals(scope: string): Record<string, string | null> {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(dismissalKey(scope)) || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter(
        ([key, token]) =>
          /^[a-z0-9._-]+:/.test(key) && (token === null || typeof token === 'string')
      )
    );
  } catch {
    return {};
  }
}

export function useSessionProgressNotices({
  scope,
  sources
}: {
  scope: string;
  sources: readonly SessionProgressSource[];
}) {
  const initial = (scope: string) => ({
    scope,
    notices: [] as SessionProgressNotice[],
    dismissed: readDismissals(scope)
  });
  const [state, setState] = useState(() => initial(scope));
  if (state.scope !== scope) setState(initial(scope));
  useEffect(() => {
    if (state.scope !== scope) return;
    try {
      sessionStorage.setItem(dismissalKey(scope), JSON.stringify(state.dismissed));
    } catch {
      // Storage restrictions still allow dismissal for the current mounted visit.
    }
  }, [scope, state.scope, state.dismissed]);
  const add = useCallback(
    (notice: SessionProgressNotice, initial = false) => {
      setState((current) => {
        if (current.scope !== scope) return current;
        const muted = Object.hasOwn(current.dismissed, notice.key);
        const attention = notice.attentionKey ?? null;
        if (initial)
          return muted && current.dismissed[notice.key] !== attention
            ? { ...current, dismissed: { ...current.dismissed, [notice.key]: attention } }
            : current;
        const shouldShow =
          !muted ||
          current.notices.some((entry) => entry.key === notice.key) ||
          (attention !== null && attention !== current.dismissed[notice.key]);
        if (!shouldShow && attention === current.dismissed[notice.key]) return current;
        return {
          ...current,
          dismissed: muted ? { ...current.dismissed, [notice.key]: attention } : current.dismissed,
          notices: shouldShow
            ? [...current.notices.filter((entry) => entry.key !== notice.key), notice]
            : current.notices
        };
      });
    },
    [scope]
  );
  const previous = useRef<{ scope: string; groups: Map<string, Map<string, string>> }>({
    scope,
    groups: new Map()
  });
  useEffect(() => {
    if (previous.current.scope !== scope) previous.current = { scope, groups: new Map() };
    const groups = previous.current.groups;
    for (const source of sources) {
      if (!source.loaded) continue;
      const prior = groups.get(source.key);
      const revisions = prior ?? new Map<string, string>();
      groups.set(source.key, revisions);
      for (const { revision, notice } of source.entries) {
        if (revisions.get(notice.key) === revision) continue;
        revisions.set(notice.key, revision);
        add(notice, !prior);
      }
    }
  }, [scope, sources, add]);
  const dismiss = useCallback(
    (key?: string) =>
      setState((current) =>
        current.scope !== scope
          ? current
          : {
              ...current,
              dismissed: {
                ...current.dismissed,
                ...Object.fromEntries(
                  current.notices
                    .filter((notice) => !key || notice.key === key)
                    .map((notice) => [notice.key, notice.attentionKey ?? null])
                )
              },
              notices: key ? current.notices.filter((notice) => notice.key !== key) : []
            }
      ),
    [scope]
  );
  const titles = new Map(
    sources.flatMap((source) =>
      source.entries.map(({ notice }) => [notice.key, notice.title] as const)
    )
  );
  const notices =
    state.scope === scope
      ? state.notices
          .filter((notice) => notice.file || titles.has(notice.key))
          .map((notice) => ({
            ...notice,
            title: titles.get(notice.key) ?? notice.title,
            detail: interfaceCopy(notice.detail)
          }))
      : [];
  return { notices, add, dismiss };
}
