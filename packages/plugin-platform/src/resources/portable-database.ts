import type { SqliteDriverPort } from '@keeco/storage/driver';
import type { SqliteDatabase } from '@keeco/storage';

export type AppStoreDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'migrate' | 'coordinate'
> &
  Partial<
    Pick<SqliteDatabase, 'withCommitGuard' | 'withLifecycleCommitGuard' | 'withReadConsumerGuard'>
  >;
