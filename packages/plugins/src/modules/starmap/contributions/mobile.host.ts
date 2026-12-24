import { starmapGroupCommandSchema, type StarmapAgentDirectory } from '@keeco/contracts';
import {
  StarmapAgentGroups,
  StarmapGroupError,
  starmapLocalScope,
  starmapNativeMemberId
} from '../store.js';
import { applyStarmapSchema } from '@keeco/local-schema';
import { sqliteEngine, type SqliteDriverPort } from '@keeco/storage/driver';
import type {
  MobileHost,
  MobileOwner,
  MobileEntry as TrustedEntryHandler
} from '../../../composition/slots/mobile.host.js';
import { starmapPath, starmapProjection } from '../identity.js';

async function openTrustedStarmapGroups(
  driver: SqliteDriverPort,
  resolveOwner: () => Promise<MobileOwner | null>,
  trustedBuiltInAgent: { id: string; name: string }
): Promise<TrustedEntryHandler> {
  await applyStarmapSchema(driver);
  const groups = new StarmapAgentGroups(sqliteEngine(driver));
  const candidates = [
    { id: starmapNativeMemberId(trustedBuiltInAgent.id), name: trustedBuiltInAgent.name }
  ];
  return async (raw) => {
    const owner = await resolveOwner();
    if (!owner?.scope) return { ok: false, status: 403, code: 'starmap_access_denied' };
    const scope = starmapLocalScope(owner.scope.tenantId, owner.ownerId);
    const command = starmapGroupCommandSchema.safeParse(raw);
    if (!command.success) return { ok: false, status: 400, code: 'starmap_group_invalid' };
    const data = command.data;
    try {
      switch (data.action) {
        case 'list':
          return {
            canManage: true,
            candidates,
            groups: await groups.list(scope, candidates)
          } satisfies StarmapAgentDirectory;
        case 'create':
          return { group: await groups.create(scope, data.input, candidates) };
        case 'update':
          return { group: await groups.update(scope, data.id, data.input, candidates) };
        case 'remove':
          await groups.remove(scope, data.id, data.input.version);
          return { ok: true, status: 204, body: null };
      }
    } catch (error) {
      if (error instanceof StarmapGroupError)
        return { ok: false, status: error.status, code: error.code };
      throw error;
    }
  };
}

export default {
  order: 10,
  value: {
    domain: 'starmap',
    accountDirectory: {
      view: starmapProjection,
      destination: starmapPath,
      async entries(driver, resolve, agent) {
        return new Map([
          ['starmap.groups', await openTrustedStarmapGroups(driver, resolve, agent)]
        ]);
      }
    },
    entry: (name) =>
      name.startsWith('account.connection.') ||
      ['account.resources', 'starmap.groups', 'peer.command'].includes(name)
  } satisfies MobileHost
};
