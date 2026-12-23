import type { AutomationSignalReader, OwnerSignalSource } from '@keeco/contracts';
export type SignalProvider = (
  read: AutomationSignalReader,
  dialect: 'pg' | 'sqlite'
) => Record<string, OwnerSignalSource>;
