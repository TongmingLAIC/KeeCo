import { localizedAssetField } from '@keeco/contracts';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';

import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import type { SessionCommandDefinition } from '@keeco/contracts';

const Demand = createContext<(() => () => void) | undefined>(undefined);
export function useCommandCatalogDemand(active: boolean) {
  const request = useContext(Demand);
  useEffect(() => {
    if (active) return request?.();
  }, [active, request]);
}
const ReservedCommands = createContext<readonly string[]>([]);
const Catalog = createContext<readonly SessionCommandDefinition[]>([]);
export function ComposerCommandCatalog({
  commands,
  request,
  reservedCommands = commands.map((command) => command.command),
  children
}: {
  request?: () => () => void;
  commands: readonly SessionCommandDefinition[];
  reservedCommands?: readonly string[];
  children: ReactNode;
}) {
  return (
    <ReservedCommands.Provider value={reservedCommands}>
      <Demand.Provider value={request}>
        <Catalog.Provider value={commands}>{children}</Catalog.Provider>
      </Demand.Provider>
    </ReservedCommands.Provider>
  );
}
export function useComposerCommandCatalog() {
  const language = useInterfaceLanguage();
  const catalog = useContext(Catalog);
  return useMemo(
    () =>
      catalog.map((command) => ({
        ...command,
        name: localizedAssetField(command, 'name', language),
        description: localizedAssetField(command, 'description', language)
      })),
    [catalog, language]
  );
}

export function useReservedComposerCommands() {
  return useContext(ReservedCommands);
}
