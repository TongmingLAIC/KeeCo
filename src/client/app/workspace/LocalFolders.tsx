import type { DesktopLocalFiles, DesktopLocalFolder } from '@keeco/contracts';
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';

export type OpenLocalFolder = DesktopLocalFolder & { parts: string[] };
type FolderState = { roots: OpenLocalFolder[]; selected: string | null };

function useFolderState(host: DesktopLocalFiles | undefined) {
  const [state, setState] = useState<FolderState>({ roots: [], selected: null });
  const [choosing, setChoosing] = useState(false);
  const inPicker = useRef(false);
  const generation = useRef(0);
  const leases = useRef(new Set<string>());
  useEffect(() => {
    const handles = leases.current;
    return () => {
      generation.current++;
      for (const token of handles) void host?.close(token).catch(() => {});
      handles.clear();
    };
  }, [host]);

  async function choose() {
    if (!host || inPicker.current) return;
    const owner = generation.current;
    inPicker.current = true;
    setChoosing(true);
    try {
      const root = await host.choose();
      if (!root) return;
      if (owner !== generation.current) {
        await host.close(root.token);
        return;
      }
      if (root.replacedToken) leases.current.delete(root.replacedToken);
      // Older hosts release their previous handle when another folder is picked.
      if (!root.volumeId) leases.current.clear();
      leases.current.add(root.token);
      setState(({ roots }) => {
        const next = roots.filter(
          (item) =>
            item.token !== root.replacedToken && (root.volumeId || item.token === root.token)
        );
        const existing = next.some((item) => item.token === root.token);
        return {
          roots: existing
            ? next.map((item) => (item.token === root.token ? { ...item, ...root } : item))
            : [...next, { ...root, parts: [] }],
          selected: root.token
        };
      });
    } finally {
      inPicker.current = false;
      setChoosing(false);
    }
  }

  async function close(token: string) {
    await host?.close(token);
    leases.current.delete(token);
    setState((current) => {
      const roots = current.roots.filter((item) => item.token !== token);
      return {
        roots,
        selected: current.selected === token ? (roots.at(-1)?.token ?? null) : current.selected
      };
    });
  }

  function select(token: string | null) {
    setState((current) =>
      token === current.selected ||
      (token !== null && !current.roots.some((root) => root.token === token))
        ? current
        : { ...current, selected: token }
    );
  }
  function update(token: string, patch: { parts: string[] } | { trusted: boolean }) {
    setState((current) => ({
      ...current,
      roots: current.roots.map((root) => (root.token === token ? { ...root, ...patch } : root))
    }));
  }
  const selected = state.roots.find((item) => item.token === state.selected);
  const volumes = new Set(
    state.roots.filter((item) => item.isVolumeRoot).map((item) => item.volumeId)
  );
  const shortcuts = state.roots.filter(
    (item) => item.isVolumeRoot || !volumes.has(item.volumeId) || item === selected
  );
  return { host, selected, shortcuts, choosing, choose, close, select, update };
}

const FolderContext = createContext<ReturnType<typeof useFolderState> | null>(null);
export const useLocalFolders = () => useContext(FolderContext);

/** Mounted outside retained app surfaces, inside the workspace owner's keyed boundary. */
export function LocalFoldersProvider({
  host,
  children
}: {
  host: DesktopLocalFiles | undefined;
  children: ReactNode;
}) {
  const folders = useFolderState(host);
  return <FolderContext.Provider value={folders}>{children}</FolderContext.Provider>;
}

export function folderShortcutLabel(folder: OpenLocalFolder, shortcuts: OpenLocalFolder[]) {
  if (
    !folder.parentName ||
    !shortcuts.some((other) => other.token !== folder.token && other.name === folder.name)
  )
    return folder.name;
  return (
    folder.parentName +
    (folder.parentName.endsWith('/') || folder.parentName.endsWith('\\') ? '' : ' / ') +
    folder.name
  );
}
