import type { RunRecord } from '@keeco/agent-runtime';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { SqliteStatement } from '@keeco/storage';
import { builtinCapabilityOwner } from '../modules/catalog.js';
import contributions from './bindings/application.guards.js';

type Guard = (
  db: Pick<SqliteDriverPort, 'query'>,
  run: RunRecord,
  capability: string
) => Promise<SqliteStatement[] | null>;

const providers = new Map<string, Guard>();
for (const entry of contributions as readonly { module: string; guards: Guard }[]) {
  if (providers.has(entry.module)) throw new Error('Duplicate application guards: ' + entry.module);
  providers.set(entry.module, entry.guards);
}

export function applicationGuardFor(capability: string) {
  const owner = builtinCapabilityOwner(capability);
  return owner ? providers.get(owner) : undefined;
}
