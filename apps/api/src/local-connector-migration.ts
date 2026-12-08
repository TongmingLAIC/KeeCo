import {
  credentialKey,
  credentialKeyId,
  credentialKeyScope,
  migrateSqliteCredentialOwner,
  type SqlCredentialStore
} from '@keeco/credentials';
import type { SqliteDriverPort } from '@keeco/storage/driver';

/** Only the owning domains' declared identity fields are rewritten. Provider
 * account identifiers, tokens, labels and OAuth exchanges remain untouched. */
export async function migrateLocalConnectorCredentials(
  db: Pick<SqliteDriverPort, 'query' | 'coordinate' | 'migrate'>,
  store: SqlCredentialStore,
  ownerId: string,
  aliases: ReadonlyMap<string, string>
): Promise<void> {
  const mapped = (id: unknown): string => {
    const next = typeof id === 'string' ? aliases.get(id) : undefined;
    if (next !== ownerId) throw new Error('connector_legacy_owner_unresolved');
    return next;
  };
  const object = (payload: unknown): Record<string, unknown> => {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new Error('connector_legacy_record_invalid');
    return payload as Record<string, unknown>;
  };
  await migrateSqliteCredentialOwner(db, store, ownerId, ({ key, payload }) => {
    const scope = credentialKeyScope(key),
      id = credentialKeyId(key);
    const record = object(payload);
    if (scope === 'connection' && record.ownerAccountId !== undefined) {
      const { ownerAccountId, ...rest } = record;
      const next: Record<string, unknown> = { ...rest, ownerId: mapped(ownerAccountId) };
      if (record.connectorId === 'tencent-meeting-cli') {
        const { accountId, ...credential } = object(record.credential);
        next.credential = { ...credential, ownerId: mapped(accountId) };
      }
      return { key, payload: next };
    }
    if (scope === 'tencent-cli-profile' && record.accountId !== undefined) {
      const { accountId, ...rest } = record;
      return { key, payload: { ...rest, version: 3, ownerId: mapped(accountId) } };
    }
    if (
      [
        'meeting-agenda-feishu',
        'meeting-agenda-tencent-cli',
        'meeting-agenda-tencent-meeting'
      ].includes(scope) &&
      aliases.has(id)
    ) {
      return { key: credentialKey(scope, mapped(id)), payload: record };
    }
    return null;
  });
}
