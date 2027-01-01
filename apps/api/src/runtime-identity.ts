import type { FastifyInstance } from 'fastify';

/** Web runtime entrypoints require persistent cloud account storage. */
export function assertRuntimeIdentityStorage(database: unknown): void {
  if (!database) throw new Error('需要持久身份存储；请在启动 KeeCo 前配置 PostgreSQL');
}

/** Web always authenticates cloud accounts; configuration cannot mint a local account. */
export function registerManagedAuthMode(app: FastifyInstance): void {
  app.get('/api/public/v1/auth-mode', async () => ({ mode: 'managed' }));
}
