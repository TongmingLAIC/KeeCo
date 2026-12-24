import type { OfficeSelection } from '@keeco/shared/api/types/office';
import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';

interface Writer {
  format?: string;
  runId: string;
  documentId: string;
  name: string;
  version: number;
}

interface Quote extends Writer {
  text: string;
  targetCount: number;
  targets: Pick<
    OfficeSelection,
    | 'blockId'
    | 'sheetId'
    | 'range'
    | 'cell'
    | 'slideId'
    | 'elementId'
    | 'startCharacter'
    | 'endCharacter'
  >[];
}

const Writers = createContext<readonly Writer[]>([]);
const Publish = createContext<((writers: Writer[]) => void) | undefined>(undefined);
const StageQuote = createContext<{ runId: string; stage: (quote: Quote) => void } | undefined>(
  undefined
);
const Pending = createContext<{ quote: Quote; active: boolean; remove: () => void } | undefined>(
  undefined
);

export const usePublishOfficeWriters = () => useContext(Publish);
export const useOfficeWriter = (documentId?: string) =>
  useContext(Writers).find((writer) => writer.documentId === documentId);

export function useOfficeRevisionRequest(documentId?: string) {
  const writer = useOfficeWriter(documentId);
  const feedback = useContext(StageQuote);
  if (!writer || !feedback || writer.runId !== feedback.runId) return;
  return (selections: OfficeSelection[], excerpt?: string) => {
    const first = selections[0];
    if (
      !first ||
      selections.some(
        (item) =>
          item.documentId !== writer.documentId ||
          item.version !== first.version ||
          item.digest !== first.digest
      )
    )
      return;
    const text = Array.from(excerpt || selections.map((item) => item.label).join(' · '));
    feedback.stage({
      documentId: writer.documentId,
      runId: writer.runId,
      name: writer.name,
      version: first.version,
      format: first.format,
      targetCount: selections.length,
      targets: (selections.length > 16 ? [first, selections.at(-1)!] : selections).map(
        ({ blockId, sheetId, cell, range, slideId, elementId, startCharacter, endCharacter }) => ({
          blockId,
          sheetId,
          cell,
          range,
          slideId,
          elementId,
          startCharacter,
          endCharacter
        })
      ),
      text: text.length > 500 ? text.slice(0, 500).join('') + '…' : text.join('')
    });
  };
}
export const usePendingOfficeQuote = () => useContext(Pending);

export function OfficeWritingFeedbackProvider({
  scope,
  runId,
  onQuote,
  children
}: {
  scope?: string;
  runId?: string;
  onQuote?: () => void;
  children: ReactNode;
}) {
  const [feed, setFeed] = useState<{ scope: string; writers: Writer[] }>();
  const [pending, setPending] = useState<{ scope: string; quote: Quote }>();
  const publish = useCallback(
    (writers: Writer[]) => {
      if (scope) setFeed({ scope, writers });
    },
    [scope]
  );
  const writers = useMemo(
    () => (scope && feed?.scope === scope ? feed.writers : []),
    [feed, scope]
  );
  const stage = useCallback(
    (quote: Quote) => {
      if (scope && runId === quote.runId) {
        setPending({ scope, quote });
        onQuote?.();
      }
    },
    [scope, runId, onQuote]
  );
  const activeStage = useMemo(
    () => (scope && runId ? { runId, stage } : undefined),
    [scope, runId, stage]
  );
  const value = useMemo(() => {
    if (!pending || pending.scope !== scope) return;
    return {
      quote: pending.quote,
      active:
        pending.quote.runId === runId &&
        writers.some(
          (writer) => writer.runId === runId && writer.documentId === pending.quote.documentId
        ),
      remove: () => setPending((current) => (current === pending ? undefined : current))
    };
  }, [pending, scope, runId, writers]);
  return (
    <Publish.Provider value={scope ? publish : undefined}>
      <Writers.Provider value={writers}>
        <StageQuote.Provider value={activeStage}>
          <Pending.Provider value={value}>{children}</Pending.Provider>
        </StageQuote.Provider>
      </Writers.Provider>
    </Publish.Provider>
  );
}
