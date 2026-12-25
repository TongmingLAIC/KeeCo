import { z } from 'zod';
import { utf8ByteLength } from './utf8.js';

/** A trusted navigation or empty-result receipt carries no new resource evidence. */
export const NO_RESULT_EVIDENCE = 'no-result-evidence' as const;

/** Owner hints for an authorized read. They neither grant readback nor prove completion. */
export interface ReadResultPolicy {
  /** Related definitions to consider when this entry is selected or succeeds. */
  readonly nextTools?: readonly string[];
  /** Keep the keys needed for the next operation together, including on a shortened page. */
  readonly list?: {
    readonly field: string;
    readonly columns: readonly string[];
    readonly indexBy?: readonly string[];
  };
  /** Supply stable source facts instead of transport metadata. A deliberate wait opts out. */
  readonly observation?: false | ((args: unknown, value: unknown) => unknown);
}

/** Keep a contiguous prefix of complete rows so indexes still address the original receipt. */
export function resultRows(rows: Iterable<unknown>, bytes: number, columns?: readonly string[]) {
  const visible: unknown[] = [];
  for (const row of rows) {
    const item =
      columns && row && typeof row === 'object' && !Array.isArray(row)
        ? Object.fromEntries(
            columns
              .filter((key) => Object.hasOwn(row, key))
              .map((key) => [key, (row as Record<string, unknown>)[key]])
          )
        : row;
    bytes -= utf8ByteLength(JSON.stringify(item)) + (visible.length ? 1 : 0);
    if (bytes < 0) break;
    visible.push(item);
  }
  return visible;
}

/**
 * How much of its source a list result holds; `total` is null when the source
 * cannot count. The host adds how much of the result the model was shown.
 */
export const resultCoverageSchema = z.object({
  total: z.number().int().nonnegative().nullable(),
  returned: z.number().int().nonnegative()
});
export type ResultCoverage = z.infer<typeof resultCoverageSchema>;

/**
 * What an application saw when it read its own write back. The host compares the
 * requested fields itself, so the application reports only what it alone can know.
 */
export const readBackSchema = z.object({
  /** Fields that are not as they should be, beyond the ones the host compares. */
  unexpected: z.array(z.string()),
  /** Why the write could not be read back; nothing else here was checked then. */
  failure: z.string().optional()
});
export type ReadBack = z.infer<typeof readBackSchema>;
