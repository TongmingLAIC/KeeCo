import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useState,
  type ReactNode
} from 'react';

const SidebarLoadingContext = createContext<(() => () => void) | null>(null);

export function SidebarLoadingScope({
  children,
  overlay = false,
  onPendingChange
}: {
  children: ReactNode;
  overlay?: boolean;
  onPendingChange?: (pending: boolean) => void;
}) {
  const [pending, setPending] = useState(0);
  const register = useCallback(() => {
    setPending((count) => count + 1);
    return () => setPending((count) => count - 1);
  }, []);
  const busy = pending > 0;
  useLayoutEffect(() => onPendingChange?.(busy), [busy, onPendingChange]);
  useLayoutEffect(() => () => onPendingChange?.(false), [onPendingChange]);

  return (
    <SidebarLoadingContext.Provider value={register}>
      {busy && <LoadingNotice label={interfaceCopy('读取中…')} overlay={overlay} />}
      {children}
    </SidebarLoadingContext.Provider>
  );
}

/** Mount while an initial read is pending in the visible sidebar. */
export function SidebarLoading({ label }: { label: string }) {
  const register = useContext(SidebarLoadingContext);
  useLayoutEffect(() => register?.(), [register]);
  return register ? null : <LoadingNotice label={label} />;
}

function LoadingNotice({ label, overlay = false }: { label: string; overlay?: boolean }) {
  return (
    <StatusNotice
      as="p"
      tone="loading"
      className="sess-muted"
      role="status"
      placement={overlay ? 'overlay' : 'inline'}
    >
      {label}
    </StatusNotice>
  );
}
