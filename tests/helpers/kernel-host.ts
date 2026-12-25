import type { Principal } from '@keeco/contracts';
import { Context } from '@keeco/cordis';
import { KernelRefusal, type CallSource } from '@keeco/harness/kernel';
import type { HostCapability } from '@keeco/harness/kernel';
import { applyKernelSchema } from '@keeco/local-schema';
import { openComposition } from '@keeco/plugin-platform/composition';
import {
  KernelHost,
  type KernelAdmission,
  type KernelNotificationTarget,
  type ShippedPlugin
} from '@keeco/plugin-platform/kernel';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { sqliteEngine, type SqliteDatabase } from '@keeco/storage';

export type TestOwner = { ownerId: string; deviceId?: string; tenantId: string; userId: string };

export const ownerPrincipal = (owner: TestOwner): Extract<Principal, { kind: 'local-owner' }> => ({
  kind: 'local-owner',
  ownerId: owner.ownerId,
  deviceId: owner.deviceId ?? 'device',
  scope: { tenantId: owner.tenantId, userId: owner.userId },
  proof: { kind: 'loopback', channel: 'trusted-host', verifiedAt: '2026-01-01T00:00:00.000Z' }
});

/** A kernel host over a real SQLite file, whose admission is the owner and one switch. */
export async function openKernelHost(
  db: SqliteDatabase,
  options: {
    owner: TestOwner;
    shipped: ShippedPlugin;
    notifications?: KernelNotificationTarget;
    offers?: readonly HostCapability[];
    admission?: Partial<KernelAdmission>;
  }
) {
  const { shipped, owner } = options;
  const state = { enabled: true, failures: [] as unknown[] };
  const person = { id: owner.ownerId, tenantId: owner.tenantId, userId: owner.userId };
  const engine = sqliteEngine(db);
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  await applyKernelSchema(db);
  await shipped.migrate?.(db);
  const kernel = new KernelHost((options.offers ?? ['storage', 'jobs', 'notifications']) as never, [
    shipped
  ]);
  const refuse = async () => {
    if (!state.enabled) throw new KernelRefusal('withdrawn', 'disabled');
  };
  const admission: KernelAdmission = {
    async admit({ source }, work) {
      await refuse();
      const { principal } = source;
      if (principal.kind !== 'local-owner') throw new KernelRefusal('denied', 'owner required');
      return engine.withCommitCheck(refuse, () => work({ ...person, id: principal.ownerId }));
    },
    restore: async (_plugin, stored): Promise<CallSource | null> =>
      state.enabled && stored.id === owner.ownerId
        ? { principal: ownerPrincipal(owner), origin: 'job' }
        : null,
    unplanned: async () => (state.enabled ? [person] : []),
    ...options.admission
  };
  kernel.connect({
    engine,
    admission,
    ownerColumn: 'owner_id',
    vault: async () => box,
    failed: (error) => void state.failures.push(error)
  });
  if (options.notifications) kernel.notifications.connect(options.notifications);
  const composition = openComposition(
    new Context(),
    [{ id: 'plugin', name: shipped.packageKey }],
    undefined,
    kernel.ports
  );
  return {
    kernel,
    state,
    engine,
    composition,
    source: { principal: ownerPrincipal(owner), origin: 'user' } satisfies CallSource,
    close: () => composition.dispose()
  };
}
