import { sha256Hex } from '@keeco/contracts/sha256';
import { z } from 'zod';
import type { EngineStatement, StorageEngine } from '@keeco/storage/driver';
import { scopedMemoryRecordSchema, type MemoryScopeRef } from '@keeco/contracts';
import { CoreMemoryError, type MemoryScopeAccess } from './core-memory-contract.js';

const recordSchema = scopedMemoryRecordSchema
  .extend({
    id: z.uuidv7().regex(/^[a-f0-9-]+$/),
    title: z.string().max(200),
    body: z.string().max(1000000).nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime()
  })
  .strict();
const schema = z.strictObject({
  version: z.literal(1),
  record: recordSchema,
  versions: z.array(
    z.strictObject({
      revision: z.number().int().positive(),
      data: recordSchema.extend({ erased: z.boolean().optional() }),
      commandId: z.string().min(1).max(256)
    })
  ),
  commands: z.array(
    z.strictObject({
      commandId: z.string().min(1).max(256),
      digest: z.string().regex(/^[a-f0-9]{64}$/),
      revision: z.number().int().positive()
    })
  )
});
export function memoryHandoffSnapshot(id: string, serialized: string) {
  if (new TextEncoder().encode(serialized).byteLength > 32 * 1024 * 1024)
    throw new CoreMemoryError('memory_invalid');
  const body = schema.parse(JSON.parse(serialized));
  if (
    body.record.id !== id ||
    body.record.deleted ||
    body.versions.length !== body.record.revision ||
    body.commands.length !== body.versions.length ||
    new Set(body.commands.map((c) => c.commandId)).size !== body.commands.length ||
    body.versions.some(
      (v, i) =>
        v.revision !== i + 1 ||
        v.data.revision !== v.revision ||
        v.data.id !== id ||
        v.data.scope.kind !== body.record.scope.kind ||
        v.data.scope.id !== body.record.scope.id ||
        !body.commands.some((c) => c.commandId === v.commandId && c.revision === v.revision)
    ) ||
    JSON.stringify(body.versions.at(-1)?.data) !== JSON.stringify(body.record)
  )
    throw new CoreMemoryError('memory_invalid');
  return body;
}
/** Every writer of a scope's rows, the PostgreSQL writers that predate the engine included, holds this key. */
export const memoryScopeKey = (scope: MemoryScopeRef) =>
  JSON.stringify(['memory', { kind: scope.kind, id: scope.id }]);

/** This is the original memory owner's private preparation, never a second memory store. */
export class MemoryHandoff<Actor> {
  private access: ((actor: Actor, id: string, write: boolean) => Promise<void>) | undefined;
  constructor(
    private readonly engine: StorageEngine,
    private readonly authority: (actor: Actor, write: boolean) => Promise<MemoryScopeAccess[]>
  ) {}
  bindAccess(check: (actor: Actor, id: string, write: boolean) => Promise<void>) {
    if (this.access) throw new Error('memory_authority_already_bound');
    this.access = check;
  }
  async checkWrite(actor: Actor, id: string) {
    await this.access?.(actor, id, true);
  }
  private async allowed(actor: Actor, scope: MemoryScopeRef, write: boolean) {
    const found = (await this.authority(actor, write)).find(
      (s) => s.kind === scope.kind && s.id === scope.id && (!write || s.writable)
    );
    if (!found) throw new CoreMemoryError('memory_denied');
    return found;
  }
  async read(actor: Actor, id: string) {
    const row = (await this.engine.query('SELECT * FROM memory_records WHERE id=?', [id])).rows[0];
    if (!row) throw new CoreMemoryError('memory_denied');
    const record = recordSchema.parse({
      id: row.id,
      scope: { kind: row.scope_kind, id: row.scope_id },
      title: row.title,
      body: row.body,
      revision: Number(row.revision),
      enabled: Boolean(row.enabled),
      private: Boolean(row.private),
      deleted: Boolean(row.deleted),
      createdAt: new Date(String(row.created_at)).toISOString(),
      updatedAt: new Date(String(row.updated_at)).toISOString()
    });
    await this.allowed(actor, record.scope, false);
    await this.access?.(actor, id, false);
    return record;
  }
  async coordinate<T>(
    actor: Actor,
    id: string,
    targetScope: MemoryScopeRef,
    work: () => Promise<T>
  ): Promise<T> {
    const row = (
      await this.engine.query('SELECT scope_kind,scope_id FROM memory_records WHERE id=?', [id])
    ).rows[0];
    const scope = row
      ? { kind: String(row.scope_kind) as MemoryScopeRef['kind'], id: String(row.scope_id) }
      : targetScope;
    await this.allowed(actor, scope, true);
    return this.engine.coordinate(memoryScopeKey(scope), async () => {
      await this.allowed(actor, scope, true);
      const result = await work();
      await this.allowed(actor, scope, true);
      return result;
    });
  }
  async snapshot(actor: Actor, id: string) {
    const record = await this.read(actor, id);
    const versions = (
      await this.engine.query(
        'SELECT revision,data,command_id FROM memory_versions WHERE record_id=? ORDER BY revision',
        [id]
      )
    ).rows;
    const commands = (
      await this.engine.query(
        'SELECT command_id,digest,revision FROM memory_commands WHERE record_id=? ORDER BY revision',
        [id]
      )
    ).rows;
    const snapshot = JSON.stringify({
      version: 1,
      record,
      versions: versions.map((r) => ({
        revision: Number(r.revision),
        data: JSON.parse(String(r.data)),
        commandId: r.command_id
      })),
      commands: commands.map((r) => ({
        revision: Number(r.revision),
        digest: String(r.digest),
        commandId: String(r.command_id)
      }))
    });
    memoryHandoffSnapshot(id, snapshot);
    return snapshot;
  }
  async assertVacant(actor: Actor, id: string, scope: MemoryScopeRef) {
    await this.allowed(actor, scope, true);
    if (
      (
        await this.engine.query(
          'SELECT id FROM memory_records WHERE id=? OR (scope_kind=? AND scope_id=?)',
          [id, scope.kind, scope.id]
        )
      ).rows.length
    )
      throw new CoreMemoryError('memory_conflict');
  }
  async stage(
    actor: Actor,
    id: string,
    transferId: string,
    snapshot: string,
    scope: MemoryScopeRef
  ) {
    const body = memoryHandoffSnapshot(id, snapshot);
    await this.allowed(actor, scope, true);
    if (body.record.private && scope.kind !== 'personal')
      throw new CoreMemoryError('memory_denied');
    const digest = sha256Hex(snapshot);
    const staged = await this.engine.query(
      `INSERT INTO memory_handoff_staging(transfer_id,record_id,scope_kind,scope_id,digest,snapshot)
       VALUES(?,?,?,?,?,?) ON CONFLICT(transfer_id) DO UPDATE SET transfer_id=excluded.transfer_id
       WHERE memory_handoff_staging.record_id=excluded.record_id
       AND memory_handoff_staging.scope_kind=excluded.scope_kind
       AND memory_handoff_staging.scope_id=excluded.scope_id
       AND memory_handoff_staging.digest=excluded.digest RETURNING transfer_id`,
      [transferId, id, scope.kind, scope.id, digest, snapshot]
    );
    if (staged.rows.length !== 1) throw new CoreMemoryError('memory_conflict');
    return digest;
  }
  async activation(
    actor: Actor,
    id: string,
    transferId: string,
    digest: string
  ): Promise<EngineStatement[]> {
    const row = (
      await this.engine.query(
        'SELECT * FROM memory_handoff_staging WHERE transfer_id=? AND record_id=? AND digest=?',
        [transferId, id, digest]
      )
    ).rows[0];
    if (!row || sha256Hex(String(row.snapshot)) !== digest)
      throw new CoreMemoryError('memory_conflict');
    const scope = {
      kind: String(row.scope_kind) as MemoryScopeRef['kind'],
      id: String(row.scope_id)
    };
    await this.assertVacant(actor, id, scope);
    const access = await this.allowed(actor, scope, true);
    const body = memoryHandoffSnapshot(id, String(row.snapshot));
    const r = body.record;
    return [
      {
        sql: `INSERT INTO memory_records(id,scope_kind,scope_id,owner_account_id,tenant_id,title,body,revision,enabled,private,deleted,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        params: [
          id,
          scope.kind,
          scope.id,
          access.accountId ?? null,
          access.tenantId ?? null,
          r.title,
          r.body,
          r.revision,
          Number(r.enabled),
          Number(r.private),
          Number(r.deleted),
          r.createdAt,
          r.updatedAt
        ],
        expectRows: 1
      },
      ...body.versions.map((v) => ({
        sql: `INSERT INTO memory_versions(record_id,revision,data,command_id,source_session_id,enabled,erased,updated_at)
        VALUES(?,?,?,?,NULL,?,?,?)`,
        params: [
          id,
          v.revision,
          JSON.stringify({ ...v.data, scope }),
          v.commandId,
          Number(v.data.enabled),
          Number(v.data.erased ?? v.data.deleted),
          v.data.updatedAt
        ],
        expectRows: 1
      })),
      ...body.commands.map((c) => ({
        sql: 'INSERT INTO memory_commands(scope_kind,scope_id,command_id,digest,record_id,revision) VALUES(?,?,?,?,?,?)',
        params: [scope.kind, scope.id, c.commandId, c.digest, id, c.revision],
        expectRows: 1
      })),
      {
        sql: 'DELETE FROM memory_handoff_staging WHERE transfer_id=?',
        params: [transferId],
        expectRows: 1
      }
    ];
  }
  async discard(actor: Actor, transferId: string) {
    const row = (
      await this.engine.query(
        'SELECT scope_kind,scope_id FROM memory_handoff_staging WHERE transfer_id=?',
        [transferId]
      )
    ).rows[0];
    if (!row) return;
    await this.allowed(
      actor,
      { kind: String(row.scope_kind) as MemoryScopeRef['kind'], id: String(row.scope_id) },
      true
    );
    await this.engine.query('DELETE FROM memory_handoff_staging WHERE transfer_id=?', [transferId]);
  }
}

export type MemoryAuthorityHandoffPort<Actor> = Pick<
  MemoryHandoff<Actor>,
  keyof MemoryHandoff<Actor>
>;
