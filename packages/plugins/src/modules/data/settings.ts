import { z } from 'zod';
import type { SqliteDatabase } from '@keeco/storage';

export const dataSettingsSchema = z.strictObject({
  embeddingModelId: z.string().uuid().nullable().default(null),
  revision: z.number().int().min(0).default(0)
});
export type DataSettings = z.infer<typeof dataSettingsSchema>;

/** Account-owned defaults. Execution bindings capture a copy at admission. */
export class DataSettingsStore {
  constructor(private readonly db: SqliteDatabase) {}
  async read(subjectId: string): Promise<DataSettings> {
    const row = (
      await this.db.query(
        'SELECT embedding_model_id,revision FROM data_settings WHERE owner_id=?',
        [subjectId]
      )
    ).rows[0];
    return {
      embeddingModelId: row?.embedding_model_id ? String(row.embedding_model_id) : null,
      revision: Number(row?.revision ?? 0)
    };
  }
  async save(subjectId: string, raw: unknown) {
    const value = dataSettingsSchema.parse(raw);
    return this.db.coordinate(`data-settings:${subjectId}`, async () => {
      if ((await this.read(subjectId)).revision !== value.revision)
        throw new Error('data_settings_conflict');
      await this.db.transaction([
        {
          sql: 'INSERT INTO data_settings VALUES(?,?,?) ON CONFLICT(owner_id) DO UPDATE SET embedding_model_id=excluded.embedding_model_id,revision=excluded.revision WHERE data_settings.revision=? RETURNING revision',
          params: [subjectId, value.embeddingModelId, value.revision + 1, value.revision],
          expectRows: 1
        }
      ]);
      return this.read(subjectId);
    });
  }
}
