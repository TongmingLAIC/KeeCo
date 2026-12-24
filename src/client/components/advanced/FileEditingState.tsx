import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
  type ReactNode
} from 'react';
import {
  EditorDraftScope,
  EditorDraftContinuation,
  type EditorScopeContinuation
} from '@keeco/shared/pluginUI/editorDraftStorage';
import { useDesktopWindow } from '@keeco/components/advanced/DesktopWindowContext';

const EditingContext = createContext<((key: string, dirty: boolean, tab?: string) => void) | null>(
  null
);
const TabContext = createContext<string | undefined>(undefined);
const DirtyTabsContext = createContext<ReadonlySet<string>>(new Set());
/** Scope existing editor reports to their owning tab, without duplicating draft state. */
export function FileEditingTab({ tabKey, children }: { tabKey: string; children: ReactNode }) {
  const parent = useContext(TabContext);
  return <TabContext.Provider value={parent ?? tabKey}>{children}</TabContext.Provider>;
}
export const useDirtyFileTabs = () => useContext(DirtyTabsContext);
/** Aggregate all mounted editors so closing an app window cannot bypass file guards. */
export function FileEditingProvider({
  children,
  draftScope,
  continuation
}: {
  children: ReactNode;
  draftScope?: string;
  continuation?: EditorScopeContinuation;
}) {
  const [scopeState, setScopeState] = useState<{
    scope: string | undefined;
    continuation: EditorScopeContinuation | undefined;
    used: string[];
  }>(() => ({
    scope: draftScope,
    continuation: undefined,
    used: continuation ? [continuation.key] : []
  }));
  const newContinuation =
    continuation !== undefined &&
    continuation.to === draftScope &&
    !scopeState.used.includes(continuation.key);
  if (scopeState.scope !== draftScope || newContinuation) {
    const accepted =
      newContinuation && continuation.from === scopeState.scope ? continuation : undefined;
    setScopeState({
      scope: draftScope,
      continuation: scopeState.scope === draftScope ? scopeState.continuation : accepted,
      used: newContinuation ? [...scopeState.used, continuation.key] : scopeState.used
    });
  }
  const [dirty, setDirty] = useState<Map<string, string | undefined>>(() => new Map());
  const report = useCallback(
    (key: string, changed: boolean, tab?: string) =>
      setDirty((current) => {
        if (current.has(key) === changed && (!changed || current.get(key) === tab)) return current;
        const next = new Map(current);
        if (changed) next.set(key, tab);
        else next.delete(key);
        return next;
      }),
    []
  );
  const setCloseWarning = useDesktopWindow()?.setCloseWarning;
  useEffect(() => {
    setCloseWarning?.(dirty.size ? '工作区有未保存或正在保存的文件，确定关闭？' : undefined);
    return () => setCloseWarning?.(undefined);
  }, [dirty, setCloseWarning]);
  useEffect(() => {
    if (!dirty.size) return;
    const protect = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', protect);
    return () => window.removeEventListener('beforeunload', protect);
  }, [dirty.size]);
  const dirtyTabs = useMemo(
    () => new Set([...dirty.values()].filter((key): key is string => Boolean(key))),
    [dirty]
  );
  return (
    <EditorDraftScope.Provider value={draftScope}>
      <EditorDraftContinuation.Provider
        value={scopeState.scope === draftScope ? scopeState.continuation : undefined}
      >
        <EditingContext.Provider value={report}>
          <DirtyTabsContext.Provider value={dirtyTabs}>{children}</DirtyTabsContext.Provider>
        </EditingContext.Provider>
      </EditorDraftContinuation.Provider>
    </EditorDraftScope.Provider>
  );
}
export function useFileEditingState(dirty: boolean) {
  const key = useId();
  const report = useContext(EditingContext);
  const tab = useContext(TabContext);
  useEffect(() => {
    report?.(key, dirty, tab);
  }, [report, key, dirty, tab]);
  useEffect(() => () => report?.(key, false), [report, key]);
}
