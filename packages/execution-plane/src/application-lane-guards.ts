import { applicationGuardFor } from '@keeco/plugins/composition/application-guards';
import type { RunRecord } from '@keeco/agent-runtime';
import type { SqliteDriverPort } from '@keeco/storage/driver';

export async function applicationLaneGuards(
  db: Pick<SqliteDriverPort, 'query'>,
  run: RunRecord,
  capability: string
) {
  return applicationGuardFor(capability)?.(db, run, capability) ?? null;
}
