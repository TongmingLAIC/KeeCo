/** Structural delivery contract; it does not claim to verify answer semantics. */
export function dataAnswerReferences(value: unknown): string[] {
  if (!value || typeof value !== 'object') return [];
  const result = value as Record<string, unknown>;
  if (result['result']) return dataAnswerReferences(result['result']);
  if (
    !['supported', 'partial'].includes(String(result['status'])) ||
    !Array.isArray(result['sources'])
  )
    return [];
  return [
    ...new Set(
      result['sources'].flatMap((source: unknown) => {
        if (!source || typeof source !== 'object') return [];
        const reference = (source as Record<string, unknown>)['reference'];
        return typeof reference === 'string' && reference ? [reference] : [];
      })
    )
  ];
}
export function dataAnswerDeliveryError(references: string[], input: unknown): string | undefined {
  if (!references.length || !input || typeof input !== 'object') return;
  const args = input as Record<string, unknown>;
  if (args['status'] !== 'completed') return;
  if (
    typeof args['summary'] === 'string' &&
    references.some((reference) => (args['summary'] as string).includes(reference))
  )
    return;
  return (
    'data_answer_not_delivered: summary must contain the actual self-contained answer, requested calculations and source evidence from the successful data.query. A completion claim or introduction is not an answer. Include relevant exact source references, for example: ' +
    references.slice(0, 4).join('; ')
  );
}
import type { SqliteDatabase } from '@keeco/storage';

/** Delivery constraints belong to the durable run ledger, not a renderer or plugin lifetime. */
export class DataAnswerLedger {
  constructor(private readonly db: SqliteDatabase) {}
  async record(subjectId: string, runId: string, bindingId: string, result: unknown) {
    const references = dataAnswerReferences(result);
    if (!references.length) return;
    await this.db.transaction([
      {
        sql: "SELECT id FROM agent_runs WHERE id=? AND status='running' AND json_extract(binding,'$.bindingId')=?",
        params: [runId, bindingId],
        expectRows: 1
      },
      {
        sql: 'INSERT INTO data_answer_delivery VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET source_references=excluded.source_references WHERE data_answer_delivery.owner_id=excluded.owner_id AND data_answer_delivery.binding_id=excluded.binding_id RETURNING run_id',
        params: [runId, subjectId, bindingId, JSON.stringify(references)],
        expectRows: 1
      }
    ]);
  }
  async references(subjectId: string, bindingId: string): Promise<string[]> {
    const rows = (
      await this.db.query(
        "SELECT d.source_references FROM data_answer_delivery d JOIN agent_runs r ON r.id=d.run_id WHERE d.owner_id=? AND d.binding_id=? AND json_extract(r.binding,'$.bindingId')=d.binding_id",
        [subjectId, bindingId]
      )
    ).rows;
    return [
      ...new Set(rows.flatMap((row) => JSON.parse(String(row.source_references)) as string[]))
    ];
  }
}
