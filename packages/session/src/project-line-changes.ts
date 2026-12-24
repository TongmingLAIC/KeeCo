import type { ProjectLineChanges } from '@keeco/contracts';
import { diffLines } from 'diff';

/** Beyond this a comparison is abandoned and the change reports no line counts. */
export const LINE_CHANGE_BUDGET_MS = 200;

function lines(text: string): number {
  if (!text) return 0;
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
}

/**
 * Lines a mutation added and removed. A created file counts its lines as added and a
 * deleted one as removed. A comparison that outlives its budget reports nothing rather
 * than a guess.
 */
export function lineChangeStat(
  before: string | null,
  after: string | null
): ProjectLineChanges | undefined {
  if (before === after) return { added: 0, removed: 0 };
  if (before === null) return { added: lines(after ?? ''), removed: 0 };
  if (after === null) return { added: 0, removed: lines(before) };
  const chunks = diffLines(before, after, { timeout: LINE_CHANGE_BUDGET_MS });
  if (!chunks) return undefined;
  let added = 0;
  let removed = 0;
  for (const chunk of chunks) {
    if (chunk.added) added += chunk.count;
    else if (chunk.removed) removed += chunk.count;
  }
  return { added, removed };
}
