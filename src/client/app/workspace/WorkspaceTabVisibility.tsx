import { createContext, useContext, useRef, type ReactNode } from 'react';
const Visibility = createContext(true);
export const useWorkspaceTabVisible = () => useContext(Visibility);
/** Resource views mount on first selection. Hiding is never resource disposal. */
export function WorkspaceTabVisibility({
  visible,
  lazy,
  children
}: {
  visible: boolean;
  lazy: boolean;
  children: ReactNode;
}) {
  const visited = useRef(false);
  if (visible) visited.current = true;
  return (
    <Visibility.Provider value={visible}>
      {!lazy || visited.current ? children : null}
    </Visibility.Provider>
  );
}
