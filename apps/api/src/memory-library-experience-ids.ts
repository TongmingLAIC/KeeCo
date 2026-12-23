import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import type { SqliteDatabase } from '@keeco/storage';
import type { Pool } from 'pg';
import type { Experience } from '@keeco/plugins/composition/libraries/memory-experience';
import { ExperienceError } from '@keeco/plugins/composition/libraries/memory-experience';

export type ReserveExperienceId = (
  tenantId: string,
  ownerId: string,
  installationId: string,
  key: string,
  experience: Experience
) => Promise<string>;

// Reserve before MCP I/O. A lost response or host restart must replay the same
// remote record and a changed payload must never reuse the original identity.
export async function openExperienceIds(db: SqliteDatabase | Pool): Promise<ReserveExperienceId> {
  const sqlite = 'coordinate' in db;
  if (sqlite) {
    await db.migrate('linkeemem-experience-requests', 1, [
      {
        sql: 'CREATE TABLE linkeemem_experience_requests (request_key TEXT PRIMARY KEY, content_digest TEXT NOT NULL, experience_id TEXT NOT NULL UNIQUE)'
      }
    ]);
  }
  const values = sqlite ? '?,?,?' : '$1,$2,$3';
  const sql = `INSERT INTO linkeemem_experience_requests (request_key,content_digest,experience_id)
    VALUES (${values}) ON CONFLICT(request_key) DO UPDATE SET request_key=excluded.request_key
    WHERE linkeemem_experience_requests.content_digest=excluded.content_digest RETURNING experience_id`;
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return async (tenantId, ownerId, installationId, key, experience) => {
    const requestKey = hash([tenantId, ownerId, installationId, key]);
    const { rows } = await db.query(sql, [requestKey, hash(experience), newEntityId()]);
    if (!rows.length) throw new ExperienceError('experience_conflict', 409);
    return String(rows[0]!.experience_id);
  };
}
