import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  StorageEngineError,
  type DomainMigrationDatabase,
  type EngineStatement,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import type { SessionSqlStatement, SessionSqliteDatabase } from '../sqlite.js';
import { advanceSyncAuthorization, openSqliteSyncStateStore } from './sync-state-store.js';
import type { HandoffRecord } from './handoff.js';
import type { SyncResourceKind } from './types.js';
import type {
  HandoffLocalOwner,
  HandoffResourceOwner,
  OwnedHandoffStore
} from './handoff-owner.js';
export type {
  HandoffLocalOwner,
  HandoffResourceOwner as SqliteHandoffResourceOwner
} from './handoff-owner.js';

export const syncHandoffsTable = defineTable({
  name: 'sync_handoffs',
  columns: {
    transfer_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    resource_kind: { type: 'text' },
    resource_id: { type: 'text' },
    source_node: { type: 'text' },
    target_node: { type: 'text' },
    phase: { type: 'text' },
    revision: { type: 'integer' },
    superseded_by: { type: 'text', nullable: true },
    record: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  indexes: [
    {
      name: 'sync_handoffs_resource_idx',
      columns: ['tenant_id', 'resource_kind', 'resource_id', 'created_at']
    }
  ]
});

export const syncHandoffLocalOwnersTable = defineTable({
  name: 'sync_handoff_local_owners',
  columns: {
    transfer_id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    owner_id: { type: 'text' },
    pairing_id: { type: 'text' },
    grant_id: { type: 'text' },
    role: { type: 'text' }
  }
});

/** Which identity a host binds handoffs to: the Web host's account, or the desktop's local owner. */
export type HandoffOwnerKind = 'account' | 'local-owner';

type Row = Record<string, EngineValue>;
type BoundOwner = HandoffLocalOwner;

const text = (value: EngineValue | undefined): string => String(value ?? '');
const parse = (value: EngineValue | undefined): HandoffRecord =>
  JSON.parse(text(value)) as HandoffRecord;
const instant = (value: string): string => new Date(value).toISOString();

const OWNER_COLUMNS =
  'o.transfer_id,o.tenant_id,o.user_id,o.owner_id,o.pairing_id,o.grant_id,o.role';

/**
 * Durable handoff records (EC-05c), the same record shape on every host so a
 * restored or inspected host can prove which node is authoritative. CAS on
 * `revision` is one conditional UPDATE, and the store owns the revision bump
 * so a caller can never fork the chain.
 */
export class SqlHandoffStore implements OwnedHandoffStore {
  private resourceOwner: HandoffResourceOwner | undefined;
  private readonly resourceOwners = new Map<SyncResourceKind, HandoffResourceOwner>();

  constructor(
    private readonly engine: StorageEngine,
    private readonly options: {
      readonly owner: HandoffOwnerKind;
      /** Brings the host's owner binding schema up to date before any access. */
      readonly prepare?: () => Promise<void>;
    }
  ) {}

  bindResourceOwner(owner: HandoffResourceOwner, kind?: SyncResourceKind): void {
    if (kind) {
      if (this.resourceOwners.has(kind)) throw new Error('handoff_resource_owner_already_bound');
      this.resourceOwners.set(kind, owner);
      return;
    }
    if (this.resourceOwner) throw new Error('handoff_resource_owner_already_bound');
    this.resourceOwner = owner;
  }

  private ownerId(owner: HandoffLocalOwner): string {
    const id = this.options.owner === 'account' ? owner.accountId : owner.ownerId;
    if (!id)
      throw new Error(
        this.options.owner === 'account'
          ? 'handoff_account_required'
          : 'handoff_local_owner_required'
      );
    return id;
  }

  private owner(row: Row): BoundOwner {
    const id = text(row['owner_id']);
    return {
      transferId: text(row['transfer_id']),
      tenantId: text(row['tenant_id']),
      userId: text(row['user_id']),
      ...(this.options.owner === 'account' ? { accountId: id } : { ownerId: id }),
      pairingId: text(row['pairing_id']),
      grantId: text(row['grant_id']),
      role: text(row['role']) as 'source' | 'target'
    } as BoundOwner;
  }

  /** A binding is written once; a second write must repeat it exactly. */
  private bindStatement(owner: HandoffLocalOwner, transferId: string): EngineStatement {
    return {
      sql: `INSERT INTO sync_handoff_local_owners
        (transfer_id,tenant_id,user_id,owner_id,pairing_id,grant_id,role) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(transfer_id) DO UPDATE SET transfer_id=excluded.transfer_id WHERE
        sync_handoff_local_owners.tenant_id=excluded.tenant_id AND sync_handoff_local_owners.user_id=excluded.user_id
        AND sync_handoff_local_owners.owner_id=excluded.owner_id AND sync_handoff_local_owners.pairing_id=excluded.pairing_id
        AND sync_handoff_local_owners.grant_id=excluded.grant_id AND sync_handoff_local_owners.role=excluded.role
        RETURNING transfer_id`,
      params: [
        transferId,
        owner.tenantId,
        owner.userId,
        this.ownerId(owner),
        owner.pairingId,
        owner.grantId,
        owner.role
      ],
      expectRows: 1
    };
  }

  private async ownerBatch(statements: readonly EngineStatement[]) {
    try {
      return await this.engine.transaction(statements);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new Error('handoff_owner_conflict', { cause: error });
      throw error;
    }
  }

  /** Local actor binding is supplied by the verified host, never copied from the source identity. */
  async bindLocalOwner(owner: HandoffLocalOwner): Promise<void> {
    const statement = this.bindStatement(owner, owner.transferId);
    await this.options.prepare?.();
    await this.ownerBatch([statement]);
  }

  async localOwner(transferId: string): Promise<BoundOwner | null> {
    await this.options.prepare?.();
    const row = (
      await this.engine.query(
        `SELECT ${OWNER_COLUMNS} FROM sync_handoff_local_owners o WHERE o.transfer_id=?`,
        [transferId]
      )
    ).rows[0];
    return row ? this.owner(row) : null;
  }

  async localResourceIds(
    tenantId: string,
    userId: string,
    kind: SyncResourceKind,
    ids: readonly string[]
  ): Promise<ReadonlySet<string>> {
    await this.options.prepare?.();
    const found = new Set<string>();
    for (let at = 0; at < ids.length; at += 500) {
      const chunk = ids.slice(at, at + 500);
      for (const row of (
        await this.engine.query(
          `SELECT DISTINCT h.resource_id FROM sync_handoffs h JOIN sync_handoff_local_owners o ON o.transfer_id=h.transfer_id
          WHERE o.tenant_id=? AND o.user_id=? AND h.resource_kind=? AND h.resource_id IN (${chunk.map(() => '?').join(',')})`,
          [tenantId, userId, kind, ...chunk]
        )
      ).rows)
        found.add(text(row['resource_id']));
    }
    return found;
  }

  async localResource(
    tenantId: string,
    userId: string,
    kind: SyncResourceKind,
    id: string
  ): Promise<{ record: HandoffRecord; owner: BoundOwner }[]> {
    await this.options.prepare?.();
    const rows = (
      await this.engine.query(
        `SELECT h.record,${OWNER_COLUMNS}
        FROM sync_handoffs h JOIN sync_handoff_local_owners o ON o.transfer_id=h.transfer_id
        WHERE o.tenant_id=? AND o.user_id=? AND h.resource_kind=? AND h.resource_id=?
        ORDER BY h.created_at,h.transfer_id`,
        [tenantId, userId, kind, id]
      )
    ).rows;
    return rows.map((row) => ({ record: parse(row['record']), owner: this.owner(row) }));
  }

  async create(record: HandoffRecord, owner?: HandoffLocalOwner): Promise<'created' | 'exists'> {
    if (owner && owner.transferId !== record.transferId) throw new Error('handoff_owner_conflict');
    const bind = owner ? [this.bindStatement(owner, record.transferId)] : [];
    await this.options.prepare?.();
    const [inserted] = await this.ownerBatch([
      {
        sql: `INSERT INTO sync_handoffs
          (transfer_id,tenant_id,resource_kind,resource_id,source_node,target_node,
           phase,revision,superseded_by,record,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(transfer_id) DO NOTHING`,
        params: [
          record.transferId,
          record.tenantId,
          record.resourceKind,
          record.resourceId,
          record.source.nodeId,
          record.target.nodeId,
          record.phase,
          record.revision,
          record.supersededBy,
          JSON.stringify(record),
          instant(record.createdAt),
          instant(record.updatedAt)
        ]
      },
      ...bind
    ]);
    return (inserted?.changes ?? 0) > 0 ? 'created' : 'exists';
  }

  async read(transferId: string): Promise<HandoffRecord | null> {
    const row = (
      await this.engine.query('SELECT record FROM sync_handoffs WHERE transfer_id=?', [transferId])
    ).rows[0];
    return row ? parse(row['record']) : null;
  }

  async update(
    transferId: string,
    expectedRevision: number,
    mutate: (record: HandoffRecord) => HandoffRecord
  ): Promise<HandoffRecord | null> {
    const observed = await this.read(transferId);
    if (!observed || observed.revision !== expectedRevision) return null;
    const resourceOwner = this.resourceOwners.get(observed.resourceKind) ?? this.resourceOwner;
    const commit = async (): Promise<HandoffRecord | null> => {
      // Every change bumps the revision, so an unchanged revision is an unchanged record.
      const current = await this.read(transferId);
      if (!current || current.revision !== expectedRevision) return null;
      const next: HandoffRecord = { ...mutate(current), revision: expectedRevision + 1 };
      const activating = next.phase === 'target-active' && current.phase !== 'target-active';
      const activation: SessionSqlStatement[] = activating
        ? ((await resourceOwner?.activation(next)) ?? [])
        : [];
      if (activation.some((statement) => statement.script))
        throw new Error('handoff_activation_script_denied');
      const local = activating ? await this.localOwner(transferId) : null;
      try {
        return await this.engine.transact(async (tx) => {
          const changed = await tx.query(
            `UPDATE sync_handoffs SET phase=?,revision=?,superseded_by=?,record=?,updated_at=?
            WHERE transfer_id=? AND revision=?`,
            [
              next.phase,
              next.revision,
              next.supersededBy,
              JSON.stringify(next),
              instant(next.updatedAt),
              transferId,
              expectedRevision
            ]
          );
          if (changed.changes !== 1) return null;
          if (activation.length)
            await tx.transaction(
              activation.map((statement) => ({
                sql: statement.sql,
                ...(statement.params ? { params: statement.params } : {}),
                ...(statement.expectRows === undefined ? {} : { expectRows: statement.expectRows })
              }))
            );
          if (local?.role === 'target')
            await tx.transaction([advanceSyncAuthorization(local.tenantId, new Date())]);
          return next;
        });
      } catch (error) {
        if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
          throw new Error('handoff_activation_conflict', { cause: error });
        throw error;
      }
    };
    return resourceOwner ? resourceOwner.coordinate(observed, commit) : commit();
  }

  async listByResource(
    tenantId: string,
    resourceKind: SyncResourceKind,
    resourceId: string
  ): Promise<HandoffRecord[]> {
    const result = await this.engine.query(
      `SELECT record FROM sync_handoffs
       WHERE tenant_id=? AND resource_kind=? AND resource_id=?
       ORDER BY created_at, transfer_id`,
      [tenantId, resourceKind, resourceId]
    );
    return result.rows.map((row) => parse(row['record']));
  }
}

export type HandoffSqliteDatabase = SessionSqliteDatabase &
  DomainMigrationDatabase &
  Parameters<typeof sqliteEngine>[0];

/**
 * The desktop's handoff ledger. Migration domain `sync-handoffs` is separate
 * from `sync` so either side can evolve without rewriting an applied checksum.
 */
export async function openSqliteHandoffStore(
  database: HandoffSqliteDatabase
): Promise<SqlHandoffStore> {
  await openSqliteSyncStateStore(database);
  const statements: SessionSqlStatement[] = [
    {
      sql: `CREATE TABLE IF NOT EXISTS sync_handoffs (
          transfer_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          source_node TEXT NOT NULL,
          target_node TEXT NOT NULL,
          phase TEXT NOT NULL,
          revision INTEGER NOT NULL,
          superseded_by TEXT,
          record TEXT NOT NULL CHECK (json_valid(record)),
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`
    },
    {
      sql: 'CREATE INDEX IF NOT EXISTS sync_handoffs_resource_idx ON sync_handoffs(tenant_id,resource_kind,resource_id,created_at)'
    }
  ];
  await database.migrate('sync-handoffs', 1, statements);
  await database.migrate('sync-handoff-single-authority', 1, [
    {
      sql: "CREATE UNIQUE INDEX sync_handoffs_one_live ON sync_handoffs(tenant_id,resource_kind,resource_id) WHERE phase NOT IN ('completed','aborted') AND superseded_by IS NULL"
    }
  ]);
  await database.migrate('sync-handoff-local-owners', 1, [
    {
      sql: `CREATE TABLE sync_handoff_local_owners(
      transfer_id TEXT PRIMARY KEY REFERENCES sync_handoffs(transfer_id), tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL, account_id TEXT NOT NULL, pairing_id TEXT NOT NULL, grant_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('source','target')))`
    }
  ]);
  // Instants are ISO-8601 text, as on every host. The rebuild keeps the
  // session and run fences, which name this table, pointing at it.
  await applyDomainMigrations(database, 'sync-handoff-instants', [
    {
      version: 1,
      rebuild: true,
      statements: [
        {
          sql: `CREATE TABLE sync_handoffs_next (
          transfer_id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          resource_kind TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          source_node TEXT NOT NULL,
          target_node TEXT NOT NULL,
          phase TEXT NOT NULL,
          revision INTEGER NOT NULL,
          superseded_by TEXT,
          record TEXT NOT NULL CHECK (json_valid(record)),
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        )`
        },
        {
          sql: `INSERT INTO sync_handoffs_next
          SELECT transfer_id,tenant_id,resource_kind,resource_id,source_node,target_node,
            phase,revision,superseded_by,record,
            strftime('%Y-%m-%dT%H:%M:%fZ', created_at / 1000.0, 'unixepoch'),
            strftime('%Y-%m-%dT%H:%M:%fZ', updated_at / 1000.0, 'unixepoch')
          FROM sync_handoffs`
        },
        { sql: 'DROP TABLE sync_handoffs' },
        { sql: 'ALTER TABLE sync_handoffs_next RENAME TO sync_handoffs' },
        {
          sql: 'CREATE INDEX sync_handoffs_resource_idx ON sync_handoffs(tenant_id,resource_kind,resource_id,created_at)'
        },
        {
          sql: "CREATE UNIQUE INDEX sync_handoffs_one_live ON sync_handoffs(tenant_id,resource_kind,resource_id) WHERE phase NOT IN ('completed','aborted') AND superseded_by IS NULL"
        }
      ]
    }
  ]);
  let ownerMigrated = false;
  return new SqlHandoffStore(sqliteEngine(database), {
    owner: 'local-owner',
    // Every access checks here; one verification per open store suffices.
    prepare: async () => {
      if (ownerMigrated) return;
      await migrateHandoffOwner(database);
      ownerMigrated = true;
    }
  });
}

/**
 * Verifies already-applied rebuild receipts unchanged. New databases rename
 * the column in place: session and run fences on other tables name this
 * table, so dropping it temporarily makes SQLite reject schema reparsing.
 */
async function migrateHandoffOwner(database: HandoffSqliteDatabase): Promise<void> {
  if (
    (
      await database.query('SELECT 1 FROM host_owner_migration_receipts WHERE domain=?', [
        'sync_handoff_owners'
      ])
    ).rows.length
  ) {
    await migrateLocalOwnerTables(database, 'sync_handoff_owners', [
      { table: 'sync_handoff_local_owners', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    return;
  }
  await database.migrate('sync-handoff-device-owner', 1, [
    { sql: 'CREATE TABLE sync_handoff_owner_backup AS SELECT * FROM sync_handoff_local_owners' },
    {
      sql: `SELECT 1 FROM sync_handoff_local_owners o WHERE NOT EXISTS(
        SELECT 1 FROM host_owner_legacy_accounts l JOIN host_owners h ON h.owner_id=l.owner_id
        WHERE l.account_id=o.account_id AND h.tenant_id=o.tenant_id AND h.owner_user_id=o.user_id) LIMIT 1`,
      expectRows: 0
    },
    {
      sql: `UPDATE sync_handoff_local_owners SET account_id=(SELECT owner_id
        FROM host_owner_legacy_accounts WHERE account_id=sync_handoff_local_owners.account_id)`
    },
    { sql: 'ALTER TABLE sync_handoff_local_owners RENAME COLUMN account_id TO owner_id' }
  ]);
}
