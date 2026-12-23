import type { EngineValue, StorageEngine, StorageTransaction } from '@keeco/storage/driver';
import { SyncError } from './types.js';
import type { SyncPrincipal, SyncResourceKind } from './types.js';
import type { SyncSelection } from './selection.js';
import {
  authorityStateFromRow,
  normalizeSelectionForKind,
  normalizedSelectionEquals,
  selectionFromNormalized,
  syncSelectionConflict,
  type SyncSelectionAuthorityPort,
  type SyncSelectionAuthorityState
} from './selection-authority.js';

type AuthorityKey = {
  tenantId: string;
  principalType: SyncPrincipal['type'];
  principalId: string;
  resourceKind: SyncResourceKind;
};

type StoredAuthority = {
  revision: number;
  resource_ids: unknown;
  workspace_ids: unknown;
  since: string | null;
  revoked_at: number | string | null;
};

/** Bound on retries after a lost primary-key race on a first write. */
const INSERT_RACE_RETRIES = 3;

const KEY_FILTER = 'tenant_id=? AND principal_type=? AND principal_id=? AND resource_kind=?';

const keyParams = (input: AuthorityKey): EngineValue[] => [
  input.tenantId,
  input.principalType,
  input.principalId,
  input.resourceKind
];

const isUniqueViolation = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';

const jsonOrNull = (values: readonly string[] | null): string | null =>
  values === null ? null : JSON.stringify(values);

const sinceOrNull = (millis: number | null): string | null =>
  millis === null ? null : new Date(millis).toISOString();

const storedJson = (value: EngineValue | undefined): unknown => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new SyncError('sync_selection_corrupt', 500, 'Stored selection is not JSON');
  }
};

const storedRow = (row: Record<string, EngineValue>): StoredAuthority => ({
  revision: Number(row['revision']),
  resource_ids: storedJson(row['resource_ids']),
  workspace_ids: storedJson(row['workspace_ids']),
  since: row['since'] === null || row['since'] === undefined ? null : String(row['since']),
  revoked_at: (row['revoked_at'] ?? null) as number | string | null
});

/**
 * The cloud selection authority: one row per (tenant, principal, kind), never
 * deleted; revoking writes the tombstone. Each mutation is one transaction
 * that first writes the row it decides on, so the no-op-or-bump decision and
 * the write cannot interleave with another writer, and the revision bump is
 * compare-and-set in SQL.
 */
export class SqlSyncSelectionAuthority implements SyncSelectionAuthorityPort {
  constructor(private readonly engine: StorageEngine) {}

  async read(input: AuthorityKey): Promise<SyncSelectionAuthorityState> {
    const row = (
      await this.engine.query(
        `SELECT revision,resource_ids,workspace_ids,since,revoked_at
           FROM sync_selection_authorities WHERE ${KEY_FILTER}`,
        keyParams(input)
      )
    ).rows[0];
    if (row === undefined) return { selection: undefined, source: 'default_all', revision: null };
    return authorityStateFromRow(input.resourceKind, storedRow(row));
  }

  async write(
    input: AuthorityKey & { selection: SyncSelection; updatedBy: string; ifRevision?: number }
  ): Promise<{ selection: SyncSelection; source: 'explicit'; revision: number }> {
    const normalized = normalizeSelectionForKind(input.resourceKind, input.selection);
    const canonical = selectionFromNormalized(normalized);
    for (let attempt = 0; attempt < INSERT_RACE_RETRIES; attempt += 1) {
      try {
        return await this.engine.transact(async (tx) => {
          const existing = await this.claimRow(tx, input);
          if (input.ifRevision !== undefined) {
            if (existing === null)
              throw syncSelectionConflict(
                'No selection authority exists; ifRevision cannot match a missing row'
              );
            if (existing.revision !== input.ifRevision)
              throw syncSelectionConflict('Selection revision changed; reread and merge');
          }
          const now = new Date().toISOString();
          if (existing === null) {
            const inserted = await tx.query(
              `INSERT INTO sync_selection_authorities
                 (tenant_id,principal_type,principal_id,resource_kind,
                  resource_ids,workspace_ids,since,revision,revoked_at,updated_at,updated_by)
               VALUES (?,?,?,?,?,?,?,1,NULL,?,?)
               RETURNING revision`,
              [
                ...keyParams(input),
                jsonOrNull(normalized.resourceIds),
                jsonOrNull(normalized.workspaceIds),
                sinceOrNull(normalized.sinceMs),
                now,
                input.updatedBy
              ]
            );
            return {
              selection: canonical,
              source: 'explicit' as const,
              revision: Number(inserted.rows[0]!['revision'])
            };
          }

          const current = authorityStateFromRow(input.resourceKind, existing);
          if (existing.revoked_at === null && current.selection !== undefined) {
            const prior = normalizeSelectionForKind(input.resourceKind, current.selection);
            if (normalizedSelectionEquals(prior, normalized))
              return {
                selection: canonical,
                source: 'explicit' as const,
                revision: existing.revision
              };
          }

          const updated = await tx.query(
            `UPDATE sync_selection_authorities
                SET resource_ids=?,workspace_ids=?,since=?,revision=revision+1,
                    revoked_at=NULL,updated_at=?,updated_by=?
              WHERE ${KEY_FILTER} AND revision=?
              RETURNING revision`,
            [
              jsonOrNull(normalized.resourceIds),
              jsonOrNull(normalized.workspaceIds),
              sinceOrNull(normalized.sinceMs),
              now,
              input.updatedBy,
              ...keyParams(input),
              existing.revision
            ]
          );
          const revision = updated.rows[0]?.['revision'];
          if (revision === undefined || revision === null)
            throw syncSelectionConflict('Selection revision changed; reread and merge');
          return { selection: canonical, source: 'explicit' as const, revision: Number(revision) };
        });
      } catch (error) {
        if (isUniqueViolation(error) && attempt < INSERT_RACE_RETRIES - 1) continue;
        throw error;
      }
    }
    throw new SyncError(
      'sync_selection_conflict',
      409,
      'Selection write did not settle after a concurrent first write'
    );
  }

  async revoke(
    input: AuthorityKey & { updatedBy: string; ifRevision?: number }
  ): Promise<{ source: 'default_all'; revision: number | null }> {
    return this.engine.transact(async (tx) => {
      const existing = await this.claimRow(tx, input);
      if (existing === null) {
        if (input.ifRevision !== undefined)
          throw syncSelectionConflict(
            'No selection authority exists; ifRevision cannot match a missing row'
          );
        return { source: 'default_all' as const, revision: null };
      }
      if (input.ifRevision !== undefined && existing.revision !== input.ifRevision)
        throw syncSelectionConflict('Selection revision changed; reread and merge');
      if (existing.revoked_at !== null)
        return { source: 'default_all' as const, revision: existing.revision };

      const now = Date.now();
      const updated = await tx.query(
        `UPDATE sync_selection_authorities
            SET revoked_at=?,revision=revision+1,updated_at=?,updated_by=?
          WHERE ${KEY_FILTER} AND revision=?
          RETURNING revision`,
        [now, new Date(now).toISOString(), input.updatedBy, ...keyParams(input), existing.revision]
      );
      const revision = updated.rows[0]?.['revision'];
      if (revision === undefined || revision === null)
        throw syncSelectionConflict('Selection revision changed; reread and merge');
      return { source: 'default_all' as const, revision: Number(revision) };
    });
  }

  /**
   * Holds the row from here to commit: a no-op write excludes every other
   * writer of it, earlier releases' row locks included. A missing row is
   * claimed by key instead, and a first insert that still loses to an
   * earlier release's insert fails its primary key and is retried.
   */
  private async claimRow(
    tx: StorageTransaction,
    input: AuthorityKey
  ): Promise<StoredAuthority | null> {
    const touch = () =>
      tx.query(
        `UPDATE sync_selection_authorities SET revision=revision WHERE ${KEY_FILTER}`,
        keyParams(input)
      );
    if ((await touch()).changes === 0) {
      await tx.lock(`sync-selection-authority:${JSON.stringify(keyParams(input))}`);
      await touch();
    }
    const row = (
      await tx.query(
        `SELECT revision,resource_ids,workspace_ids,since,revoked_at
           FROM sync_selection_authorities WHERE ${KEY_FILTER}`,
        keyParams(input)
      )
    ).rows[0];
    return row === undefined ? null : storedRow(row);
  }
}
