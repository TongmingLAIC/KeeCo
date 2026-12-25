import type { FastifyInstance } from 'fastify';
import type { LocalOwnerExecutionProof } from '@keeco/contracts';
import type { AuthorizationPortService } from '@keeco/identity';
import { applyKernelSchema } from '@keeco/local-schema';
import type { KernelHost } from '@keeco/plugin-platform/kernel';
import type { SecretsAccess } from '@keeco/secrets';
import { sqliteEngine, type SqliteDatabase } from '@keeco/storage';
import { kernelResourceType, localKernelAdmission } from '../local-kernel-admission.js';

/** Connects what this device keeps for kernel plugins. Call it before one of them is mounted. */
export async function connectKernelData(
  app: FastifyInstance,
  kernel: KernelHost,
  host: Omit<Parameters<typeof localKernelAdmission>[0], 'proof'> & {
    readonly database: SqliteDatabase;
    readonly authorization: AuthorizationPortService;
    readonly secrets: Pick<SecretsAccess, 'box'> | null;
    principal(owner: { tenantId: string; userId: string }): Promise<{
      localOwnerAuthentication: LocalOwnerExecutionProof;
    }>;
  }
): Promise<void> {
  const { database, secrets } = host;
  await applyKernelSchema(database);
  const admission = localKernelAdmission({
    ...host,
    proof: async (owner) => (await host.principal(owner)).localOwnerAuthentication
  });
  for (const { packageKey, migrate } of kernel.shipped) {
    await migrate?.(database);
    host.authorization.evaluator(kernelResourceType(packageKey), admission.evaluator(packageKey));
  }
  kernel.connect({
    engine: sqliteEngine(database),
    admission,
    ownerColumn: 'owner_id',
    ...(secrets ? { vault: () => secrets.box() } : {}),
    failed: (error, job) => app.log.warn({ err: error, ...job }, 'plugin job failed')
  });
  let stop: (() => Promise<void>) | undefined;
  app.addHook('onReady', async () => {
    stop = kernel.jobs.start();
  });
  app.addHook('onClose', async () => {
    await stop?.();
  });
}
