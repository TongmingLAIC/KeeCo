import {
  personalMemoryEntryCommandSchema,
  personalMemoryEntrySchema,
  type PersonalMemoryEntryCommand
} from '@keeco/contracts';
import { sha256Hex } from '@keeco/contracts/sha256';
import { newEntityId } from '@keeco/ids';
import { CoreMemoryError, type MemoryScopeAccess } from './core-memory-contract.js';

type Value = string | number | null;
type Query = (sql: string, values: Value[]) => Promise<Record<string, unknown>[]>;

export function personalMemoryScope(scopes: readonly MemoryScopeAccess[], write = false) {
  const scope = scopes.find(({ kind }) => kind === 'personal');
  if (!scope || (write && !scope.writable)) throw new CoreMemoryError('memory_denied');
  return scope.id;
}

const latest = `NOT EXISTS (
  SELECT 1 FROM memory_entry_versions newer
  WHERE newer.owner_id=v.owner_id AND newer.id=v.id AND newer.revision>v.revision
)`;

export function personalMemoryEntries(read: Query) {
  return {
    async list(owner: string) {
      const rows = await read(
        `SELECT v.id,v.revision,v.kind,v.content AS text,v.source_session_id AS "sourceSessionId",
           v.created_at AS "createdAt",v.updated_at AS "updatedAt"
         FROM memory_entry_versions v WHERE v.owner_id=$1 AND v.content IS NOT NULL AND ${latest}
         ORDER BY v.updated_at DESC,v.id DESC`,
        [owner]
      );
      return rows.map((row) => personalMemoryEntrySchema.parse(row));
    },
    async write(
      owner: string,
      input: PersonalMemoryEntryCommand,
      source?: { sessionId?: string },
      authorizeCommit?: () => Promise<void>
    ) {
      const parsed = personalMemoryEntryCommandSchema.safeParse(input);
      if (!parsed.success) throw new CoreMemoryError('memory_invalid');
      const { commandId, change } = parsed.data;
      const digest = sha256Hex(JSON.stringify([change, source?.sessionId ?? null]));
      const [prior] = await read(
        'SELECT id,revision,command_digest FROM memory_entry_versions WHERE owner_id=$1 AND command_id=$2',
        [owner, commandId]
      );
      if (prior) {
        if (prior.command_digest !== digest) throw new CoreMemoryError('memory_conflict');
        return { id: String(prior.id), revision: Number(prior.revision), replayed: true };
      }

      const id = change.operation === 'create' ? newEntityId() : change.id;
      const [current] = await read(
        `SELECT revision,kind,content,source_session_id,created_at FROM memory_entry_versions
         WHERE owner_id=$1 AND id=$2 ORDER BY revision DESC LIMIT 1`,
        [owner, id]
      );
      if (change.operation !== 'create') {
        if (!current || current.revision !== change.expectedRevision)
          throw new CoreMemoryError('memory_conflict');
        if (current.content === null) throw new CoreMemoryError('memory_deleted');
      }
      const kind = change.operation === 'revoke' ? String(current!.kind) : change.kind;
      const text = change.operation === 'revoke' ? null : change.text;
      if (
        text !== null &&
        (
          await read(
            `SELECT 1 FROM memory_entry_versions v
             WHERE v.owner_id=$1 AND v.id<>$2 AND v.kind=$3 AND v.content=$4 AND ${latest} LIMIT 1`,
            [owner, id, kind, text]
          )
        ).length
      )
        throw new CoreMemoryError('memory_duplicate');
      const now = new Date().toISOString();
      const revision = Number(current?.revision ?? 0) + 1;
      await authorizeCommit?.();
      await read(
        `INSERT INTO memory_entry_versions
           (owner_id,id,revision,kind,content,source_session_id,created_at,updated_at,command_id,command_digest)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [
          owner,
          id,
          revision,
          kind,
          text,
          current ? (current.source_session_id as string | null) : (source?.sessionId ?? null),
          current ? String(current.created_at) : now,
          now,
          commandId,
          digest
        ]
      );
      return { id, revision, replayed: false };
    }
  };
}
