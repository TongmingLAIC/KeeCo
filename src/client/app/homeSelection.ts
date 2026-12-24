import { createContext, useCallback, useState } from 'react';
import type { DeviceRuntimeProps, HomeSelection } from '@keeco/shared/pluginUI/deviceRuntime';

export const HomeSelectionContext = createContext<HomeSelection | undefined>(undefined);
export const SelectionPublisherContext = createContext<DeviceRuntimeProps['publish'] | undefined>(
  undefined
);

export function useHomeSelection() {
  const [selection, setSelection] = useState<HomeSelection>();
  const publish = useCallback((entry: HomeSelection) => {
    setSelection(entry);
    return () => setSelection((current) => (current === entry ? undefined : current));
  }, []);
  return { selection, publish };
}
