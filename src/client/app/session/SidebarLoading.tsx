import { LoadingLogo } from '@keeco/components/basic/LoadingLogo';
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
      {children}
      {busy && <LoadingNotice label={interfaceCopy('读取中…')} overlay={overlay} />}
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
    <div className="sess-sidebar-loading" role="status" data-overlay={overlay || undefined}>
      <LoadingLogo size={overlay ? 32 : 20} />
      <span className="sess-sr-only">{label}</span>
    </div>
  );
}
