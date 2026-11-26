import { useEffect, useRef, useState } from 'react';
import { copyDeferredTextToClipboard } from '@keeco/components/basic';
import type { OfficeDocument } from '@keeco/shared/api/types/office';
import { prepareSheetClipboard, type SheetCopyProgress } from './officeSheetClipboard';

type CopyState =
  | { kind: 'idle' }
  | { kind: 'loading'; label: string; progress: SheetCopyProgress }
  | { kind: 'ready'; label: string }
  | { kind: 'copied'; label: string; count: number }
  | { kind: 'error'; message: string };
type CopyEvent = { preventDefault: () => void; clipboardData: Pick<DataTransfer, 'setData'> };

export function useOfficeSheetClipboard(
  document: OfficeDocument | undefined,
  sheetId: string | undefined,
  values: Record<string, string>,
  active: boolean
) {
  const [state, setState] = useState<CopyState>({ kind: 'idle' });
  const pending = useRef<AbortController | undefined>(undefined);
  const prepared = useRef<{ key: string; text: string } | undefined>(undefined);
  useEffect(() => {
    pending.current?.abort();
    prepared.current = undefined;
    setState({ kind: 'idle' });
    return () => {
      pending.current?.abort();
    };
  }, [active, document?.documentId, document?.version, document?.digest, sheetId]);
  useEffect(() => {
    if (state.kind !== 'copied') return;
    const timer = setTimeout(() => setState({ kind: 'idle' }), 4000);
    return () => clearTimeout(timer);
  }, [state]);
  const cancel = () => {
    pending.current?.abort();
    pending.current = undefined;
    prepared.current = undefined;
    setState({ kind: 'idle' });
  };
  const copy = (event: CopyEvent, range: string) => {
    event.preventDefault();
    if (!active || !document || !sheetId) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    const current = () => !controller.signal.aborted && pending.current === controller;
    try {
      const key = JSON.stringify([
        document.documentId,
        document.version,
        document.digest,
        sheetId,
        range,
        values
      ]);
      const snapshot = prepareSheetClipboard(document, sheetId, range, values);
      const text = prepared.current?.key === key ? prepared.current.text : snapshot.immediate;
      if (text !== undefined) {
        event.clipboardData.setData('text/plain', text);
        setState({ kind: 'copied', label: snapshot.label, count: snapshot.cellCount });
        return;
      }
      setState({ kind: 'loading', label: snapshot.label, progress: { completed: 0, total: 1 } });
      const content = snapshot.read(controller.signal, (progress) => {
        if (current()) setState({ kind: 'loading', label: snapshot.label, progress });
      });
      // Start the write during the gesture. Waiting for network first loses user activation in WebKit.
      // Unsupported/denied clipboard APIs keep the completed snapshot for a second native copy gesture.
      const writing = copyDeferredTextToClipboard(content, controller.signal);
      void content
        .then(async (text) => {
          if (!current()) return;
          prepared.current = { key, text };
          const copied = await writing;
          if (current())
            setState(
              copied
                ? { kind: 'copied', label: snapshot.label, count: snapshot.cellCount }
                : { kind: 'ready', label: snapshot.label }
            );
        })
        .catch((error) => {
          if (current())
            setState({
              kind: 'error',
              message: error instanceof Error ? error.message : '复制未完成，请重试。'
            });
        });
    } catch (error) {
      if (current())
        setState({
          kind: 'error',
          message: error instanceof Error ? error.message : '复制未完成，请重试。'
        });
    }
  };
  return { state, copy, cancel };
}
