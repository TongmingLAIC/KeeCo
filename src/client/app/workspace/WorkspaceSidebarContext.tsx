import { createContext, useContext, useId, useMemo, useState, type ReactNode } from 'react';

export interface WorkspaceSidebar {
  id: string;
  open: boolean;
  toggle: () => void;
}

type SidebarKind = 'capabilities' | 'files' | 'knowledge' | 'settings';
const WorkspaceSidebarContext = createContext<Record<SidebarKind, WorkspaceSidebar> | undefined>(
  undefined
);

function useSidebarState(): WorkspaceSidebar {
  const id = useId();
  const [open, setOpen] = useState(true);
  return useMemo(() => ({ id, open, toggle: () => setOpen((value) => !value) }), [id, open]);
}

export function WorkspaceSidebarProvider({ children }: { children: ReactNode }) {
  const capabilities = useSidebarState();
  const files = useSidebarState();
  const knowledge = useSidebarState();
  const settings = useSidebarState();
  const sidebars = useMemo(
    () => ({ capabilities, files, knowledge, settings }),
    [capabilities, files, knowledge, settings]
  );
  return (
    <WorkspaceSidebarContext.Provider value={sidebars}>{children}</WorkspaceSidebarContext.Provider>
  );
}

export function useWorkspaceSidebar(kind?: SidebarKind) {
  const sidebars = useContext(WorkspaceSidebarContext);
  return kind ? sidebars?.[kind] : undefined;
}
