import { KernelRefusal, type KernelInstallation, type KernelPort } from '@keeco/harness/kernel';
import { newEntityId } from '@keeco/ids';
import type { Call, Collection, JsonObject, PluginSql, Storage } from '@keeco/kernel-api';
import { defineTable, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import {
  pluginOf,
  type KernelAdmission,
  type KernelOwner,
  type OpenTransactions
} from './kernel-admission.js';
import { assertOwnTables } from './kernel-sql.js';

export const kernelPluginRecordsTable = defineTable({
  name: 'kernel_plugin_records',
  columns: {
    id: { type: 'text', primaryKey: true },
    plugin: { type: 'text' },
    owner_id: { type: 'text' },
    collection: { type: 'text' },
    record_id: { type: 'text' },
    revision: { type: 'integer' },
    sealed: { type: 'text' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['plugin', 'owner_id', 'collection', 'record_id']]
});

/** Authenticated encryption under a key from the host's keyring. */
export interface KernelVault {
  encrypt(plaintext: string, aad: Uint8Array): string;
  decrypt(sealed: string, aad: Uint8Array): string;
}
export interface KernelStorageTarget {
  readonly engine: StorageEngine;
  readonly admission: KernelAdmission;
  /** Collections are refused without one. */
  readonly vault?: () => Promise<KernelVault>;
  readonly ownerColumn: PluginSql['ownerColumn'];
}

const MAX_RECORD = 1024 * 1024;
const MAX_PAGE = 100;

/** The `storage` capability of a host composition. */
export class KernelStorage implements KernelPort<'storage'> {
  private target: KernelStorageTarget | undefined;
  constructor(
    private readonly transactions: OpenTransactions,
    /** The tables a plugin shipped with this release declares. */
    private readonly tables: (plugin: string) => readonly string[]
  ) {}

  connect(target: KernelStorageTarget): void {
    if (this.target) throw new Error('kernel storage is already connected');
    this.target = target;
  }

  open(installation: KernelInstallation): Storage {
    const plugin = pluginOf(installation);
    const connected = () => {
      if (!this.target) throw new KernelRefusal('unavailable', 'Storage is not ready here.');
      return this.target;
    };
    const transact = <T>(
      call: Call,
      run: (query: Query, owner: KernelOwner) => Promise<T>
    ): Promise<T> => {
      const target = connected();
      const within = (
        tx: Parameters<Parameters<StorageEngine['transact']>[0]>[0],
        owner: KernelOwner
      ) =>
        this.transactions.hold(call, tx, owner, () =>
          run(async (sql, params) => (await tx.query(sql, params)).rows, owner)
        );
      const outer = this.transactions.of(call);
      if (outer) return outer.tx.transact((tx) => within(tx, outer.owner));
      return target.admission.admit(
        { plugin, source: installation.calls.sourceOf(call) },
        (owner) => target.engine.transact((tx) => within(tx, owner))
      );
    };

    return {
      transaction: async (call, run) => {
        const target = connected();
        const tables = new Set(this.tables(plugin));
        if (!tables.size)
          throw new KernelRefusal('denied', 'Only a plugin shipped with a release has tables.');
        return transact(call, (query, owner) =>
          run({
            owner: owner.id,
            ownerColumn: target.ownerColumn,
            query: async <T extends object>(sql: string, params?: readonly EngineValue[]) => {
              assertOwnTables(sql, tables);
              return (await query(sql, params)) as unknown as readonly T[];
            }
          })
        );
      },
      collection: <T extends JsonObject>(name: string): Collection<T> => {
        if (!/^[a-z][a-z0-9-]{0,63}$/.test(name))
          throw new TypeError(`collection ${name} is not a lower-case name`);
        const aad = (owner: string, id: string, revision: number) =>
          new TextEncoder().encode(
            JSON.stringify(['kernel-plugin-record', plugin, owner, name, id, revision])
          );
        // The key is ready before the transaction opens, which must not wait for the keyring.
        const sealed = async <R>(
          call: Call,
          run: (query: Query, owner: KernelOwner, vault: KernelVault) => Promise<R>
        ) => {
          const vault = await connected().vault?.();
          if (!vault) throw new KernelRefusal('unavailable', 'This host has no encryption key.');
          return transact(call, (query, owner) => run(query, owner, vault));
        };
        const record = (row: Row, owner: string, vault: KernelVault) => {
          const id = String(row['record_id']);
          const revision = Number(row['revision']);
          return {
            id,
            revision,
            value: JSON.parse(vault.decrypt(String(row['sealed']), aad(owner, id, revision))) as T
          };
        };
        const key = (owner: KernelOwner, id: string) => [plugin, owner.id, name, id];
        const changed = () =>
          new KernelRefusal('conflict', `The record in ${name} changed since it was read.`);
        return {
          get: (call, id) =>
            sealed(call, async (query, owner, vault) => {
              const [row] = await query(
                `SELECT record_id, revision, sealed FROM kernel_plugin_records
                  WHERE plugin = ? AND owner_id = ? AND collection = ? AND record_id = ?`,
                key(owner, id)
              );
              return row ? record(row, owner.id, vault) : null;
            }),
          list: (call, { cursor, limit = MAX_PAGE } = {}) =>
            sealed(call, async (query, owner, vault) => {
              const size = Math.min(Math.max(Math.trunc(limit), 1), MAX_PAGE);
              const rows = await query(
                `SELECT record_id, revision, sealed FROM kernel_plugin_records
                  WHERE plugin = ? AND owner_id = ? AND collection = ?
                    AND (CAST(? AS TEXT) IS NULL OR record_id > ?)
                  ORDER BY record_id LIMIT ?`,
                [plugin, owner.id, name, cursor ?? null, cursor ?? null, size + 1]
              );
              const items = rows.slice(0, size).map((row) => record(row, owner.id, vault));
              return { items, next: rows.length > size ? items.at(-1)!.id : null };
            }),
          put: (call, id, value, revision) =>
            sealed(call, async (query, owner, vault) => {
              if (!id || id.length > 200)
                throw new TypeError('A record id has 1 to 200 characters.');
              const text = JSON.stringify(value);
              if (text.length > MAX_RECORD) throw new TypeError('A record holds at most 1 MB.');
              const next = (revision ?? 0) + 1;
              const ciphertext = vault.encrypt(text, aad(owner.id, id, next));
              const now = new Date().toISOString();
              const rows =
                revision === null
                  ? await query(
                      `INSERT INTO kernel_plugin_records
                         (id, plugin, owner_id, collection, record_id, revision, sealed, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT (plugin, owner_id, collection, record_id) DO NOTHING RETURNING id`,
                      [newEntityId(), ...key(owner, id), next, ciphertext, now]
                    )
                  : await query(
                      `UPDATE kernel_plugin_records SET revision = ?, sealed = ?, updated_at = ?
                        WHERE plugin = ? AND owner_id = ? AND collection = ? AND record_id = ?
                          AND revision = ? RETURNING id`,
                      [next, ciphertext, now, ...key(owner, id), revision]
                    );
              if (!rows.length) throw changed();
              return { id, revision: next, value };
            }),
          delete: (call, id, revision) =>
            transact(call, async (query, owner) => {
              const rows = await query(
                `DELETE FROM kernel_plugin_records
                  WHERE plugin = ? AND owner_id = ? AND collection = ? AND record_id = ?
                    AND revision = ? RETURNING id`,
                [...key(owner, id), revision]
              );
              if (!rows.length) throw changed();
            })
        };
      }
    };
  }
}
type Row = Record<string, EngineValue>;
type Query = (sql: string, params?: readonly EngineValue[]) => Promise<Row[]>;
