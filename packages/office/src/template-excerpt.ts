/** Project a bounded, read-only excerpt from an inspected, authorized template revision. */
export function templateExcerpt(format: 'docx' | 'xlsx', metadata: unknown): string[][] {
  if (!metadata || typeof metadata !== 'object') return [];
  if (format === 'docx' && 'blocks' in metadata && Array.isArray(metadata.blocks)) {
    const paragraphs: string[][] = [];
    for (const block of metadata.blocks) {
      if (block?.type !== 'paragraph' || typeof block.text !== 'string' || !block.text.trim())
        continue;
      paragraphs.push([
        typeof block.style === 'string' ? block.style : '',
        block.text.slice(0, 260)
      ]);
      if (paragraphs.length === 8) break;
    }
    return paragraphs;
  }
  if (!('sheets' in metadata) || !Array.isArray(metadata.sheets)) return [];
  const cells = metadata.sheets[0]?.cells;
  if (!Array.isArray(cells)) return [];
  const rows: string[][] = [];
  let columns = 0;
  for (const cell of cells) {
    const address = cell?.cell;
    if (
      typeof address !== 'string' ||
      !/^[A-F](?:[1-9]|1[0-2])$/.test(address) ||
      typeof cell.displayValue !== 'string'
    )
      continue;
    const column = address.charCodeAt(0) - 65;
    const row = Number(address.slice(1)) - 1;
    (rows[row] ??= [])[column] = cell.displayValue.slice(0, 100);
    columns = Math.max(columns, column + 1);
  }
  return Array.from({ length: rows.length }, (_, r) =>
    Array.from({ length: columns }, (_, c) => rows[r]?.[c] ?? '')
  );
}
