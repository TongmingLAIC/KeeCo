import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type SetStateAction
} from 'react';
import { z } from 'zod';
import { useEditorDraft } from './editorDraftStorage';

/** Visibility only; restoring a reading position never grants file access. */
export const OfficeViewActive = createContext(true);
/** Only session hosts opt into account-scoped PPT toolbar defaults. */
export const SessionPptToolbarScope = createContext<string | undefined>(undefined);
/** Keyboard tab navigation owns focus; passive reading restoration must not take it. */
export const OfficeViewRestoreFocus = createContext(true);
const coordinate = z.number().finite().min(0).max(100_000_000);
export const officeScrollSchema = z.object({ top: coordinate, left: coordinate });
export const emptyOfficeScroll = { top: 0, left: 0 };

/** A retained editor can become active before its outer pane has a size. */
export function useOfficeScrollRestore(
  target: RefObject<HTMLElement | null>,
  position: z.infer<typeof officeScrollSchema>,
  identity: string,
  ready = true,
  onRestore?: () => void
) {
  const active = useContext(OfficeViewActive);
  const restored = useRef('');
  const callback = useRef(onRestore);
  callback.current = onRestore;
  useLayoutEffect(() => {
    if (!active || !ready) {
      restored.current = '';
      return;
    }
    const node = target.current;
    if (!node || restored.current === identity) return;
    let disposed = false;
    let observer: ResizeObserver | undefined;
    const restore = () => {
      if (disposed || restored.current === identity) return;
      if (node.clientHeight <= 0 || node.clientWidth <= 0) return;
      restored.current = identity;
      callback.current?.();
      node.scrollTop = position.top;
      node.scrollLeft = position.left;
      observer?.disconnect();
    };
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(restore);
      observer.observe(node);
    }
    restore();
    return () => {
      disposed = true;
      observer?.disconnect();
    };
  }, [active, ready, identity, target, position.top, position.left]);
  return () => active && restored.current === identity;
}

/** Task-local UI recovery, separate from native document versions and edit drafts. */
export function useOfficeViewState<T>(
  documentId: string | undefined,
  kind: string,
  initial: T,
  schema: z.ZodType<T>
): [T, (change: SetStateAction<T>) => void] {
  const { store } = useEditorDraft<T>();
  const resource = `office-view:${kind}:${documentId ?? ''}`;
  const read = () => {
    try {
      const restored = schema.safeParse(documentId ? store.read(resource) : undefined);
      return restored.success ? restored.data : initial;
    } catch {
      return initial;
    }
  };
  const [state, setState] = useState(() => ({ scope: store.scope, resource, value: read() }));
  if (state.scope !== store.scope || state.resource !== resource) {
    const continued =
      state.resource === resource &&
      store.continuationFrom === state.scope &&
      store.continuationFrom !== undefined;
    setState({ scope: store.scope, resource, value: continued ? state.value : read() });
  }
  useEffect(() => {
    if (documentId && state.scope === store.scope && state.resource === resource)
      store.write(resource, state.value);
  }, [documentId, resource, state, store]);
  const change = useCallback(
    (update: SetStateAction<T>) =>
      setState((current) => {
        if (current.scope !== store.scope || current.resource !== resource) return current;
        const value =
          typeof update === 'function' ? (update as (previous: T) => T)(current.value) : update;
        return value === current.value ? current : { ...current, value };
      }),
    [store.scope, resource]
  );
  return [state.value, change];
}
