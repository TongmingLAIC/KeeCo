import { sha256Hex } from '@keeco/contracts/sha256';
import { newEntityId } from '@keeco/ids';
import {
  defineTable,
  type EngineValue,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  saveScopedMemorySchema,
  deleteScopedMemorySchema,
  type SaveScopedMemory,
  type DeleteScopedMemory,
  type ScopedMemoryRecord,
  type MemoryScopeRef,
  type MemoryDocumentView,
  type SaveMemoryDocument,
  type PersonalMemoryEntryCommand,
  type MemoryDocumentHistory,
  type MemoryDocumentHistoryIndex
} from '@keeco/contracts';
import type { PortableCallGate } from './admission-portable.js';
import { CoreMemoryError, type MemoryScopeAccess } from './core-memory-contract.js';
import { MemoryHandoff, memoryScopeKey, type MemoryAuthorityHandoffPort } from './handoff.js';
import { personalMemoryEntries, personalMemoryScope } from './personal-entries.js';
export { CoreMemoryError, type MemoryScopeAccess } from './core-memory-contract.js';

/** Current identity/resource authority, supplied by the application boundary. */
export interface MemoryScopeAuthority<Actor> {
  /** The actor's scopes, read outside any transaction. */
  scopes(actor: Actor, write: boolean): Promise<MemoryScopeAccess[]>;
  /**
   * Inside the transaction that acts on `decided`: rejects `memory_denied`
   * unless the actor's scopes are still exactly `decided`, and holds the rows
   * they rest on until that transaction commits. An authority that cannot
   * read through `tx` omits it and is asked again immediately before.
   */
  hold?(
    tx: StorageTransaction,
    actor: Actor,
    write: boolean,
    decided: readonly MemoryScopeAccess[]
  ): Promise<void>;
}

/** A replayed command whose digest was recorded under the scope's former id. */
export type MemoryLegacyDigests = (
  tx: StorageTransaction,
  command: { commandId: string; recordId: string; revision: number }
) => Promise<{ scopeId: string; digest: string }[]>;

/**
 * A write that a capability call makes: it joins that call's result through
 * `resourceMutation` and commits with it when the call's result is atomic.
 */
export interface MemoryResourceWrite {
  readonly capability: string;
  readonly writer: Parameters<StorageEngine['resourceMutation']>[1];
  /** Refuses the write unless the scope's document is enabled as its transaction reads it. */
  readonly enabledOnly: boolean;
  readonly expectedRecordId?: string;
  /** A saved document keeps the privacy its transaction reads rather than the one supplied. */
  readonly keepPrivacy: boolean;
  /** Runs first in the write's transaction, on its `tx`; a rejection refuses the write. */
  check(tx: StorageTransaction, atomic: boolean): Promise<void>;
}

/** A model write never replaces text that the owner disabled and withheld from model context. */
export const memoryDocumentDisabled = () =>
  Object.assign(new CoreMemoryError('memory_denied'), { message: 'memory_document_disabled' });

/** Public domain contract shared by every host; private engine state is never part of a host port. */
export type CoreMemoryPort<Actor> = Pick<CoreMemory<Actor>, keyof CoreMemory<Actor>>;

export const memoryRecordsTable = defineTable({
  name: 'memory_records',
  columns: {
    id: { type: 'text', primaryKey: true },
    scope_kind: { type: 'text' },
    scope_id: { type: 'text' },
    owner_account_id: { type: 'text', nullable: true },
    tenant_id: { type: 'text', nullable: true },
    title: { type: 'text' },
    body: { type: 'text', nullable: true },
    revision: { type: 'integer' },
    enabled: { type: 'boolean' },
    private: { type: 'boolean' },
    deleted: { type: 'boolean' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  indexes: [{ name: 'memory_records_scope', columns: ['scope_kind', 'scope_id', 'id'] }]
});

export const memoryVersionsTable = defineTable({
  name: 'memory_versions',
  columns: {
    record_id: { type: 'text' },
    revision: { type: 'integer' },
    data: { type: 'json' },
    command_id: { type: 'text', nullable: true },
    source_session_id: { type: 'text', nullable: true },
    enabled: { type: 'boolean' },
    erased: { type: 'boolean' },
    updated_at: { type: 'timestamp' }
  }
});

export const memoryCommandsTable = defineTable({
  name: 'memory_commands',
  columns: {
    scope_kind: { type: 'text' },
    scope_id: { type: 'text' },
    command_id: { type: 'text' },
    digest: { type: 'text' },
    record_id: { type: 'text' },
    revision: { type: 'integer' }
  }
});

export const memoryHandoffStagingTable = defineTable({
  name: 'memory_handoff_staging',
  columns: {
    transfer_id: { type: 'text', primaryKey: true },
    record_id: { type: 'text' },
    scope_kind: { type: 'text' },
    scope_id: { type: 'text' },
    digest: { type: 'text' },
    snapshot: { type: 'text' }
  }
});

export const memoryEntryVersionsTable = defineTable({
  name: 'memory_entry_versions',
  columns: {
    owner_id: { type: 'text' },
    id: { type: 'text' },
    revision: { type: 'integer' },
    kind: { type: 'text' },
    content: { type: 'text', nullable: true },
    source_session_id: { type: 'text', nullable: true },
    created_at: { type: 'text' },
    updated_at: { type: 'text' },
    command_id: { type: 'text' },
    command_digest: { type: 'text' }
  }
});

type Row = Record<string, EngineValue>;
export const memoryRecordView = (row: Row): ScopedMemoryRecord => ({
  id: String(row.id),
  scope: { kind: row.scope_kind as MemoryScopeRef['kind'], id: String(row.scope_id) },
  title: String(row.title),
  body: row.body === null ? null : String(row.body),
  revision: Number(row.revision),
  enabled: Boolean(row.enabled),
  private: Boolean(row.private),
  deleted: Boolean(row.deleted),
  createdAt: new Date(String(row.created_at)).toISOString(),
  updatedAt: new Date(String(row.updated_at)).toISOString()
});
const sameScope = (a: MemoryScopeRef, b: MemoryScopeRef) => a.kind === b.kind && a.id === b.id;
/** Live documents first, oldest first; then tombstones, newest first. */
const byDocumentOrder = (a: Row, b: Row) =>
  Number(a.deleted) - Number(b.deleted) ||
  (a.deleted
    ? String(b.updated_at).localeCompare(String(a.updated_at))
    : String(a.created_at).localeCompare(String(b.created_at))) ||
  String(a.id).localeCompare(String(b.id));
const historyRecord = `SELECT id FROM memory_records WHERE scope_kind=? AND scope_id=?
  ORDER BY deleted,updated_at DESC,id LIMIT 1`;
type VersionData = ScopedMemoryRecord & { erased?: boolean };
const entriesOver = (query: (sql: string, params: EngineValue[]) => Promise<{ rows: Row[] }>) =>
  personalMemoryEntries(
    async (sql, values) => (await query(sql.replace(/\$\d+/g, '?'), values)).rows
  );

/** One current Markdown per scope; whole-document versions and command receipts commit together. */
export class CoreMemory<Actor> {
  readonly authorityHandoff: MemoryAuthorityHandoffPort<Actor>;
  constructor(
    private readonly engine: StorageEngine,
    private readonly authority: MemoryScopeAuthority<Actor>,
    private readonly gate: PortableCallGate,
    private readonly legacyDigests?: MemoryLegacyDigests
  ) {
    this.authorityHandoff = new MemoryHandoff(engine, (actor, write) => {
      if (this.gate.closed) throw new Error('core_memory_closed');
      return authority.scopes(actor, write);
    });
  }
  close() {
    this.gate.close();
  }
  drain() {
    return this.gate.drain();
  }
  get closed() {
    return this.gate.closed;
  }

  /** Reads between two authority decisions that must agree. */
  private read<T>(actor: Actor, work: (scopes: MemoryScopeAccess[]) => Promise<T>): Promise<T> {
    return this.gate.run(
      () => new Error('core_memory_closed'),
      async () => {
        const scopes = await this.authority.scopes(actor, false);
        const result = await work(scopes);
        const current = await this.authority.scopes(actor, false);
        if (JSON.stringify(current) !== JSON.stringify(scopes))
          throw new CoreMemoryError('memory_denied');
        return result;
      }
    );
  }
  private allowed(scopes: readonly MemoryScopeAccess[], scope: MemoryScopeRef, write = false) {
    const access = scopes.find((item) => sameScope(item, scope) && (!write || item.writable));
    if (!access) throw new CoreMemoryError('memory_denied');
    return access;
  }
  /** A host checks these owner bindings before and after a resource read.
   * They stay out of the public scope list. */
  scopeAccess(actor: Actor) {
    return this.gate.run(
      () => new Error('core_memory_closed'),
      () => this.authority.scopes(actor, false)
    );
  }
  scopes(actor: Actor) {
    return this.read(actor, async (scopes) =>
      scopes.map(({ kind, id, label, writable }) => ({ kind, id, label, writable }))
    );
  }
  listPersonalEntries(actor: Actor) {
    return this.read(actor, (scopes) =>
      entriesOver((sql, params) => this.engine.query(sql, params)).list(personalMemoryScope(scopes))
    );
  }
  writePersonalEntry(
    actor: Actor,
    input: PersonalMemoryEntryCommand,
    source?: { sessionId?: string },
    call?: MemoryResourceWrite
  ) {
    return this.gate.run(
      () => new Error('core_memory_closed'),
      async () => {
        const owner = personalMemoryScope(await this.authority.scopes(actor, true), true);
        const scope = { kind: 'personal' as const, id: owner };
        const write = () =>
          this.engine.coordinate(JSON.stringify(['memory entries', owner]), async () => {
            const decided = await this.authority.scopes(actor, true);
            if (personalMemoryScope(decided, true) !== owner)
              throw new CoreMemoryError('memory_denied');
            return this.transact(call, async (tx) => {
              await this.authority.hold?.(tx, actor, true, decided);
              if (call?.enabledOnly) await requireEnabled(tx, scope);
              return entriesOver((sql, params) => tx.query(sql, params)).write(
                owner,
                input,
                source
              );
            });
          });
        // The document's state is read under the scope's key, which every writer takes before the entries key.
        return call?.enabledOnly ? this.engine.coordinate(memoryScopeKey(scope), write) : write();
      }
    );
  }
  /** `work` as one transaction, or as the resource mutation of `call` when a capability call writes. */
  private transact<T>(
    call: MemoryResourceWrite | undefined,
    work: (tx: StorageTransaction) => Promise<T>
  ): Promise<T> {
    if (!call) return this.engine.transact(work);
    return this.engine.resourceMutation(call.capability, call.writer, async (tx, atomic) => {
      await call.check(tx, atomic);
      return work(tx);
    });
  }
  list(actor: Actor, scope: MemoryScopeRef, query = '') {
    return this.read(actor, async (scopes) => {
      this.allowed(scopes, scope);
      const rows = (
        await this.engine.query(
          'SELECT * FROM memory_records WHERE scope_kind=? AND scope_id=? AND NOT deleted ORDER BY created_at,id',
          [scope.kind, scope.id]
        )
      ).rows.map(memoryRecordView);
      const needle = query.toLowerCase();
      return rows.filter((row) => `${row.title}\n${row.body ?? ''}`.toLowerCase().includes(needle));
    });
  }
  async current(actor: Actor, scope: MemoryScopeRef): Promise<ScopedMemoryRecord | null> {
    return (await this.currentMany(actor, [scope]))[0] ?? null;
  }

  /** Read one authorized snapshot for all requested scopes, including empty/tombstoned scopes. */
  currentMany(
    actor: Actor,
    requested: readonly MemoryScopeRef[]
  ): Promise<(ScopedMemoryRecord | null)[]> {
    return this.read(actor, async (scopes) => {
      for (const scope of requested) this.allowed(scopes, scope);
      if (!requested.length) return [];
      const rows = (
        await this.engine.query(
          `SELECT * FROM memory_records WHERE ${requested.map(() => '(scope_kind=? AND scope_id=?)').join(' OR ')}`,
          requested.flatMap(({ kind, id }) => [kind, id])
        )
      ).rows.sort(byDocumentOrder);
      return requested.map((scope) => {
        const matching = rows.filter(
          (row) => row.scope_kind === scope.kind && row.scope_id === scope.id
        );
        const records = matching.filter((row) => !row.deleted).map(memoryRecordView);
        if (!records.length) return matching[0] ? memoryRecordView(matching[0]) : null;
        return {
          ...records[0]!,
          updatedAt: records
            .map((record) => record.updatedAt)
            .sort()
            .at(-1)!,
          body:
            records.length > 1
              ? records.map((record) => `# ${record.title}\n\n${record.body ?? ''}`).join('\n\n')
              : records[0]!.body,
          revision: records.reduce((sum, record) => sum + record.revision, 0),
          enabled: records.every((record) => record.enabled),
          private: records.some((record) => record.private)
        };
      });
    });
  }
  /** The scope and privacy of each of `ids` whose record lies in a scope the actor may read. */
  recordScopes(
    actor: Actor,
    ids: readonly string[]
  ): Promise<{ id: string; scope: MemoryScopeRef; private: boolean }[]> {
    return this.read(actor, async (scopes) => {
      if (!ids.length) return [];
      const rows = (
        await this.engine.query(
          `SELECT id,scope_kind,scope_id,private FROM memory_records WHERE id IN (${ids.map(() => '?').join(',')})`,
          [...ids]
        )
      ).rows;
      return rows
        .map((row) => ({
          id: String(row.id),
          scope: { kind: row.scope_kind as MemoryScopeRef['kind'], id: String(row.scope_id) },
          private: Boolean(row.private)
        }))
        .filter(({ scope }) => scopes.some((item) => sameScope(item, scope)));
    });
  }
  async document(actor: Actor, scope: MemoryScopeRef): Promise<MemoryDocumentView> {
    const current = await this.current(actor, scope);
    return {
      memory: { text: current?.body ?? '' },
      revision: current?.revision ?? 0,
      enabled: current?.deleted ? true : (current?.enabled ?? true),
      private: current?.private ?? false,
      updatedAt: current?.updatedAt ?? null
    };
  }
  saveDocument(
    actor: Actor,
    input: SaveMemoryDocument,
    source?: { sessionId?: string },
    call?: MemoryResourceWrite
  ) {
    return this.save(
      actor,
      {
        commandId: input.commandId,
        expectedRevision: input.expectedRevision,
        scope: input.scope,
        body: input.memory.text,
        title: '',
        enabled: input.enabled,
        private: input.private ?? false
      },
      source,
      call
    );
  }
  history(actor: Actor, scope: MemoryScopeRef): Promise<MemoryDocumentHistory[]> {
    return this.read(actor, async (scopes) => {
      this.allowed(scopes, scope);
      const rows = (
        await this.engine.query(
          `SELECT revision,data,command_id FROM memory_versions WHERE record_id=(${historyRecord})
           ORDER BY revision DESC LIMIT 50`,
          [scope.kind, scope.id]
        )
      ).rows;
      return rows.map(historyVersionView);
    });
  }
  historyIndex(
    actor: Actor,
    scope: MemoryScopeRef,
    options: { beforeRevision?: number; limit?: number } = {}
  ): Promise<MemoryDocumentHistoryIndex> {
    const limit = options.limit ?? 20;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      (options.beforeRevision !== undefined &&
        (!Number.isSafeInteger(options.beforeRevision) || options.beforeRevision < 1))
    )
      throw new CoreMemoryError('memory_invalid');
    return this.read(actor, async (scopes) => {
      this.allowed(scopes, scope);
      const before = options.beforeRevision ?? null;
      const rows = (
        await this.engine.query(
          `SELECT revision,command_id,enabled,updated_at,erased FROM memory_versions
           WHERE record_id=(${historyRecord}) AND (CAST(? AS BIGINT) IS NULL OR revision<CAST(? AS BIGINT))
           ORDER BY revision DESC LIMIT ?`,
          [scope.kind, scope.id, before, before, limit + 1]
        )
      ).rows;
      const items = rows.slice(0, limit).map((row) => ({
        revision: Number(row.revision),
        commandId: row.command_id === null ? null : String(row.command_id),
        enabled: Boolean(row.enabled),
        updatedAt: new Date(String(row.updated_at)).toISOString(),
        erased: Boolean(row.erased)
      }));
      return { items, nextBeforeRevision: rows.length > limit ? items.at(-1)!.revision : null };
    });
  }
  historyVersion(
    actor: Actor,
    scope: MemoryScopeRef,
    revision: number
  ): Promise<MemoryDocumentHistory | null> {
    if (!Number.isSafeInteger(revision) || revision < 1)
      throw new CoreMemoryError('memory_invalid');
    return this.read(actor, async (scopes) => {
      this.allowed(scopes, scope);
      const row = (
        await this.engine.query(
          `SELECT revision,data,command_id FROM memory_versions
           WHERE record_id=(${historyRecord}) AND revision=CAST(? AS BIGINT)`,
          [scope.kind, scope.id, revision]
        )
      ).rows[0];
      return row ? historyVersionView(row) : null;
    });
  }
  async save(
    actor: Actor,
    input: SaveScopedMemory,
    source?: { sessionId?: string },
    call?: MemoryResourceWrite
  ) {
    const labels = {
      global: '全局记忆',
      personal: '个人记忆',
      team: '团队记忆',
      project: '项目记忆',
      agent: '智能体记忆'
    };
    const parsed = saveScopedMemorySchema.safeParse({ ...input, title: labels[input.scope.kind] });
    if (!parsed.success || (parsed.data.private && parsed.data.scope.kind !== 'personal'))
      throw new CoreMemoryError('memory_invalid');
    return this.write(actor, parsed.data, false, source, call);
  }
  async forget(
    actor: Actor,
    input: DeleteScopedMemory,
    source?: { sessionId?: string },
    call?: MemoryResourceWrite
  ) {
    const parsed = deleteScopedMemorySchema.safeParse(input);
    if (!parsed.success) throw new CoreMemoryError('memory_invalid');
    return this.write(actor, parsed.data, true, source, call);
  }
  private write(
    actor: Actor,
    input: SaveScopedMemory | DeleteScopedMemory,
    forgotten: boolean,
    source?: { sessionId?: string },
    call?: MemoryResourceWrite
  ) {
    return this.gate.run(
      () => new Error('core_memory_closed'),
      async () => {
        this.allowed(await this.authority.scopes(actor, true), input.scope, true);
        const { commandId, ...semantic } = input;
        const digest = sha256Hex(JSON.stringify([forgotten, semantic]));
        return this.engine.coordinate(memoryScopeKey(input.scope), async () => {
          const decided = await this.authority.scopes(actor, true);
          const access = this.allowed(decided, input.scope, true);
          const owned = await this.engine.query(
            'SELECT id FROM memory_records WHERE scope_kind=? AND scope_id=?',
            [input.scope.kind, input.scope.id]
          );
          for (const row of owned.rows)
            await this.authorityHandoff.checkWrite(actor, String(row.id));
          return this.transact(call, async (tx) => {
            await this.authority.hold?.(tx, actor, true, decided);
            // Write first: holds every row of the scope against writers that lock rows, not the scope key.
            await tx.query(
              'UPDATE memory_records SET revision=revision WHERE scope_kind=? AND scope_id=?',
              [input.scope.kind, input.scope.id]
            );
            if (call?.enabledOnly) await requireEnabled(tx, input.scope);
            const prior = (
              await tx.query(
                'SELECT digest,record_id,revision FROM memory_commands WHERE scope_kind=? AND scope_id=? AND command_id=?',
                [input.scope.kind, input.scope.id, commandId]
              )
            ).rows[0];
            if (prior) {
              const receipt = {
                id: String(prior.record_id),
                revision: Number(prior.revision),
                replayed: true
              };
              if (prior.digest === digest) return receipt;
              const legacy = this.legacyDigests
                ? await this.legacyDigests(tx, {
                    commandId,
                    recordId: receipt.id,
                    revision: receipt.revision
                  })
                : [];
              if (
                legacy.some(
                  (row) =>
                    row.digest ===
                    sha256Hex(
                      JSON.stringify([
                        forgotten,
                        { ...semantic, scope: { ...semantic.scope, id: row.scopeId } }
                      ])
                    )
                )
              )
                return receipt;
              throw new CoreMemoryError('memory_conflict');
            }
            // Resolve the singleton only after the scope lock and command replay check.
            // Retrying a document create must not acquire a different semantic digest.
            const rows = (
              await tx.query('SELECT * FROM memory_records WHERE scope_kind=? AND scope_id=?', [
                input.scope.kind,
                input.scope.id
              ])
            ).rows.sort(byDocumentOrder);
            const documents = rows.filter((row) => !row.deleted);
            const previousDocument =
              documents[0] ??
              [...rows].sort(
                (a, b) =>
                  String(b.updated_at).localeCompare(String(a.updated_at)) ||
                  String(a.id).localeCompare(String(b.id))
              )[0];
            const id = input.id ?? (previousDocument ? String(previousDocument.id) : newEntityId());
            const current = (await tx.query('SELECT * FROM memory_records WHERE id=?', [id]))
              .rows[0];
            if (
              current &&
              (current.scope_kind !== input.scope.kind || current.scope_id !== input.scope.id)
            )
              throw new CoreMemoryError('memory_denied');
            if (current?.deleted && input.id) throw new CoreMemoryError('memory_deleted');
            const currentRevision = current ? Number(current.revision) : 0;
            const combinedRevision = documents.reduce((sum, row) => sum + Number(row.revision), 0);
            const observedRevision =
              !input.id && documents.length ? combinedRevision : currentRevision;
            if (
              (call?.expectedRecordId !== undefined && call.expectedRecordId !== id) ||
              (input.expectedRevision !== undefined &&
                observedRevision !== input.expectedRevision) ||
              (input.id !== undefined && !current)
            )
              throw new CoreMemoryError('memory_conflict');
            const now = await tx.now();
            if (documents.length > 1 && current && !forgotten) {
              const combined = {
                ...memoryRecordView(current),
                body: documents.map((row) => `# ${row.title}\n\n${row.body ?? ''}`).join('\n\n'),
                revision: combinedRevision,
                enabled: documents.every((row) => Boolean(row.enabled)),
                private: documents.some((row) => Boolean(row.private))
              };
              await tx.query(
                `INSERT INTO memory_versions(record_id,revision,data,command_id,source_session_id,enabled,erased,updated_at)
                 VALUES(?,?,?,NULL,NULL,?,?,?) ON CONFLICT(record_id,revision) DO NOTHING`,
                [
                  id,
                  combined.revision,
                  JSON.stringify(combined),
                  Number(combined.enabled),
                  0,
                  combined.updatedAt
                ]
              );
            }
            const save = forgotten ? null : (input as SaveScopedMemory);
            const privacy =
              save && call?.keepPrivacy
                ? documents.length
                  ? documents.some((row) => Boolean(row.private))
                  : Boolean(previousDocument?.private)
                : save?.private;
            const revision = Math.max(currentRevision, combinedRevision) + 1;
            const row = (
              await tx.query(
                `INSERT INTO memory_records(id,scope_kind,scope_id,owner_account_id,tenant_id,title,body,revision,enabled,private,deleted,created_at,updated_at)
                 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                 ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,revision=excluded.revision,
                   enabled=excluded.enabled,private=excluded.private,deleted=excluded.deleted,
                   updated_at=excluded.updated_at RETURNING *`,
                [
                  id,
                  input.scope.kind,
                  input.scope.id,
                  access.accountId ?? null,
                  access.tenantId ?? null,
                  save?.title ?? '',
                  save?.body ?? null,
                  revision,
                  Number(save?.enabled ?? false),
                  Number(privacy ?? (current ? Boolean(current.private) : false)),
                  Number(forgotten),
                  now,
                  now
                ]
              )
            ).rows[0]!;
            // A scope has one Markdown document. Retire legacy split rows only after the
            // caller has explicitly saved the complete text; keep their audit snapshots.
            for (const previous of documents.filter((item) => item.id !== id))
              await tx.query(
                'UPDATE memory_records SET deleted=?,body=NULL,enabled=?,updated_at=? WHERE id=?',
                [1, 0, now, String(previous.id)]
              );
            if (forgotten) await eraseVersions(tx, input.scope);
            const view = memoryRecordView(row);
            // Whole-document version snapshot. Conversation reads only the current Markdown.
            await tx.query(
              `INSERT INTO memory_versions(record_id,revision,data,command_id,source_session_id,enabled,erased,updated_at)
               VALUES(?,?,?,?,?,?,?,?)`,
              [
                id,
                revision,
                JSON.stringify(view),
                commandId,
                source?.sessionId || null,
                Number(view.enabled),
                Number(view.deleted),
                view.updatedAt
              ]
            );
            await tx.query(
              'INSERT INTO memory_commands(scope_kind,scope_id,command_id,digest,record_id,revision) VALUES(?,?,?,?,?,?)',
              [input.scope.kind, input.scope.id, commandId, digest, id, revision]
            );
            return { id, revision, replayed: false };
          });
        });
      }
    );
  }
}

function historyVersionView(row: Row): MemoryDocumentHistory {
  const data = JSON.parse(String(row.data)) as VersionData;
  return {
    revision: Number(row.revision),
    memory: { text: data.body ?? '' },
    enabled: data.enabled,
    updatedAt: data.updatedAt,
    commandId: row.command_id === null ? null : String(row.command_id),
    erased: data.erased ?? data.deleted
  };
}

async function requireEnabled(tx: StorageTransaction, scope: MemoryScopeRef) {
  const { rows } = await tx.query(
    'SELECT enabled FROM memory_records WHERE scope_kind=? AND scope_id=? AND NOT deleted',
    [scope.kind, scope.id]
  );
  if (!rows.every((row) => Boolean(row.enabled))) throw memoryDocumentDisabled();
}

/** Forgetting a scope erases the text of every version any of its records kept. */
async function eraseVersions(tx: StorageTransaction, scope: MemoryScopeRef) {
  const versions = (
    await tx.query(
      `SELECT record_id,revision,data FROM memory_versions WHERE record_id IN
       (SELECT id FROM memory_records WHERE scope_kind=? AND scope_id=?)`,
      [scope.kind, scope.id]
    )
  ).rows;
  for (const version of versions) {
    const data = JSON.parse(String(version.data)) as VersionData;
    await tx.query('UPDATE memory_versions SET data=?,erased=? WHERE record_id=? AND revision=?', [
      JSON.stringify({ ...data, body: null, title: '', erased: true }),
      1,
      String(version.record_id),
      Number(version.revision)
    ]);
  }
}
