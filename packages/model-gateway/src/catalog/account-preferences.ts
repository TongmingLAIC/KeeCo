import { StorageEngineError, type StorageEngine } from '@keeco/storage/driver';

/**
 * A personal default-model preference is keyed by account, so a claim moves
 * it with the account. The claim executor already holds the authoritative
 * account ids; resolving identity again here would reopen the ambiguity a
 * claim settles. Structural mirror of the sessions service port: the catalog
 * must not depend on a plugin package.
 */
export interface ClaimPreferenceFact {
  readonly defaultModelId: string | null;
  readonly defaultModelName: string | null;
}

export interface ClaimPreferencePort {
  read(accountId: string): Promise<ClaimPreferenceFact | null>;
  /** Moves the source row only when the target has none; false otherwise. */
  move(fromAccountId: string, toAccountId: string): Promise<boolean>;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : String(value ?? ''));
const nullableText = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/** Account preferences in `account_model_preferences`. */
export class SqlClaimPreferencePort implements ClaimPreferencePort {
  constructor(private readonly engine: StorageEngine) {}

  async read(accountId: string): Promise<ClaimPreferenceFact | null> {
    const row = (
      await this.engine.query(
        `SELECT default_model_id,default_model_name
           FROM account_model_preferences WHERE account_id=?`,
        [accountId]
      )
    ).rows[0];
    return row
      ? {
          defaultModelId: text(row['default_model_id']),
          defaultModelName: nullableText(row['default_model_name'])
        }
      : null;
  }

  async move(fromAccountId: string, toAccountId: string): Promise<boolean> {
    if (fromAccountId === toAccountId) return false;
    try {
      // An existing target row is never overwritten, and the source then stays as evidence.
      await this.engine.transaction([
        {
          sql: `INSERT INTO account_model_preferences
                  (account_id,default_model_id,default_model_name,updated_at)
                SELECT ?,p.default_model_id,p.default_model_name,p.updated_at
                  FROM account_model_preferences p
                 WHERE p.account_id=?
                   AND NOT EXISTS (
                     SELECT 1 FROM account_model_preferences t WHERE t.account_id=?)
                ON CONFLICT (account_id) DO NOTHING`,
          params: [toAccountId, fromAccountId, toAccountId],
          expectRows: 1
        },
        {
          sql: 'DELETE FROM account_model_preferences WHERE account_id=?',
          params: [fromAccountId]
        }
      ]);
      return true;
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        return false;
      throw error;
    }
  }
}
