import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { ReactNode } from 'react';
import type { DocxBlock } from '@keeco/shared/api/types/office';

type Cell = NonNullable<DocxBlock['cells']>[number];

/** A cell's padding: its own tcMar (a single inset on every edge) or the table's
 *  tblCellMar, whose edges may differ. */
function cellPadding(cell: Cell, margins: DocxBlock['cellMarginsPt']): string | undefined {
  if (cell.cellMarginPt !== undefined) return `${cell.cellMarginPt}pt`;
  if (!margins) return undefined;
  const edge = (pt: number | undefined) => `${pt ?? 0}pt`;
  return `${edge(margins.top)} ${edge(margins.right)} ${edge(margins.bottom)} ${edge(margins.left)}`;
}

/** One renderer for current editing and fixed snapshots, using native grid
 * positions rather than treating each physical Word cell as one column.
 */
export function OfficeWordTable({
  table,
  blocks,
  renderParagraph,
  ancestors = []
}: {
  table: DocxBlock;
  blocks: readonly DocxBlock[];
  renderParagraph: (block: DocxBlock) => ReactNode;
  ancestors?: readonly string[];
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (ancestors.length > 32 || ancestors.includes(table.blockId))
    return (
      <StatusNotice as="p" tone="warning" role="status">
        {interfaceCopy('此处表格嵌套无法完整展示，请下载查看原件。')}
      </StatusNotice>
    );
  const paragraphs = blocks.filter(
    (block) => block.type === 'cell' && block.table === table.blockId
  );
  const byId = new Map(blocks.map((block) => [block.blockId, block]));
  const rows = table.rows ?? Math.max(0, ...paragraphs.map((block) => (block.row ?? 0) + 1));
  const columns =
    table.columns ?? Math.max(1, ...paragraphs.map((block) => (block.column ?? 0) + 1));
  const cells: Cell[] =
    table.cells ??
    Array.from({ length: rows }, (_, row) =>
      Array.from({ length: columns }, (_, column) => ({
        row,
        column,
        rowSpan: 1,
        columnSpan: 1,
        children: paragraphs
          .filter((block) => block.row === row && block.column === column)
          .map((block) => ({ type: 'paragraph' as const, blockId: block.blockId }))
      }))
    ).flat();
  const byPosition = new Map(cells.map((cell) => [`${cell.row}:${cell.column}`, cell]));
  const rootCell = (cell: Cell): Cell => {
    const seen = new Set<Cell>();
    let current = cell;
    while (current.mergedInto && !seen.has(current)) {
      seen.add(current);
      const next = byPosition.get(`${current.mergedInto.row}:${current.mergedInto.column}`);
      if (!next) break;
      current = next;
    }
    return current;
  };
  const grouped = new Map<Cell, Array<Cell['children'][number]>>();
  for (const cell of cells) {
    const root = rootCell(cell);
    grouped.set(root, [
      ...(grouped.get(root) ?? []),
      ...cell.children.filter(
        (item) =>
          cell === root ||
          item.type === 'table' ||
          Boolean(byId.get(item.blockId)?.text || byId.get(item.blockId)?.images?.length)
      )
    ]);
  }
  const total = table.gridWidthsPt?.reduce((sum, width) => sum + width, 0);
  const rowStyleAt = (row: number) => table.rowStyles?.find((style) => style.row === row);
  // Leading rows marked repeatHeader form the table head, which a printed table
  // repeats on each page; Word only repeats a contiguous run at the top.
  let headerRowCount = 0;
  while (headerRowCount < rows && rowStyleAt(headerRowCount)?.repeatHeader) headerRowCount++;

  const renderRow = (row: number) => {
    const visible = cells.filter((cell) => cell.row === row && !cell.mergedInto);
    const covered = new Set<number>();
    for (const cell of cells) {
      if (cell.mergedInto || cell.row > row || cell.row + cell.rowSpan <= row) continue;
      for (let col = cell.column; col < cell.column + cell.columnSpan; col++) covered.add(col);
    }
    const positions = new Map(visible.map((cell) => [cell.column, cell]));
    const content: ReactNode[] = [];
    for (let column = 0; column < columns; column++) {
      const cell = positions.get(column);
      if (!cell) {
        if (!covered.has(column))
          content.push(<td key={`gap:${column}`} className="office-word-grid-gap" aria-hidden />);
        continue;
      }
      content.push(
        <td
          key={column}
          rowSpan={cell.rowSpan}
          colSpan={cell.columnSpan}
          style={{
            background: cell.background ? `#${cell.background}` : undefined,
            // Word cells default to top alignment; the grid and reader get it
            // from CSS, but the paper and snapshot stylesheets do not, so set
            // it here to keep every renderer on Word's default.
            verticalAlign: cell.verticalAlign ?? 'top',
            width: cell.widthPt ? `${cell.widthPt}pt` : undefined,
            whiteSpace: cell.noWrap ? 'nowrap' : undefined,
            // A cell's own tcMar wins; otherwise it inherits the table's
            // tblCellMar, which sets each edge independently.
            padding: cellPadding(cell, table.cellMarginsPt),
            // tcFitText shrinks the cell's text to fit its column; CSS has
            // no shrink-to-fit, so scale the font down a step instead.
            fontSize: cell.fitText ? '0.85em' : undefined,
            // A cell with its own four borders frames itself in the ink
            // colour, distinct from the table's grid lines. A direct table
            // border overrides the default grid: box inks every cell edge,
            // outer clears the inside rules so the table frame stands alone.
            border:
              cell.border === 'box'
                ? '1px solid currentColor'
                : table.border === 'box'
                  ? '1px solid currentColor'
                  : table.border === 'outer'
                    ? 'none'
                    : undefined,
            writingMode:
              cell.textDirection === 'tbRl'
                ? 'vertical-rl'
                : cell.textDirection === 'btLr'
                  ? 'vertical-lr'
                  : undefined
          }}
        >
          {(grouped.get(cell) ?? []).map((item) => {
            const block = byId.get(item.blockId);
            if (!block) return null;
            return item.type === 'table' ? (
              <OfficeWordTable
                key={block.blockId}
                table={block}
                blocks={blocks}
                renderParagraph={renderParagraph}
                ancestors={[...ancestors, table.blockId]}
              />
            ) : (
              renderParagraph(block)
            );
          })}
        </td>
      );
    }
    // A row's trHeight sets its height in points; a table row's CSS height is a
    // minimum, so atLeast and exact both map to `height`. cantSplit keeps the
    // row on one page across a print break.
    const rowStyle = rowStyleAt(row);
    return (
      <tr
        key={row}
        style={{
          ...(rowStyle?.heightPt && rowStyle.heightRule !== 'auto'
            ? { height: `${rowStyle.heightPt}pt` }
            : {}),
          ...(rowStyle?.cantSplit ? { breakInside: 'avoid' as const } : {})
        }}
      >
        {content}
      </tr>
    );
  };

  return (
    <>
      {table.layoutWarnings?.length ? (
        <StatusNotice as="p" tone="error" role="status">
          {interfaceCopy('表格包含异常合并标记，部分单元格按独立格展示；原件会保留。')}
        </StatusNotice>
      ) : null}
      <table
        className="office-word-table"
        aria-label={interfaceCopy('Word 表格')}
        style={{
          // tblW may be a fixed width, a percentage of the text column, or full
          // width; a percent/full table does not also state widthPt.
          width: table.widthPt
            ? `${table.widthPt}pt`
            : table.widthMode === 'full'
              ? '100%'
              : table.widthPercent
                ? `${table.widthPercent}%`
                : undefined,
          maxWidth: '100%',
          // tblLayout=autofit lets the browser size columns to their content;
          // the stylesheet's fixed layout stands in for a fixed grid.
          tableLayout: table.autofit ? 'auto' : undefined,
          // A table narrower than the text column sits where tblPr/jc and
          // tblInd place it; a full-width table leaves these undefined.
          marginLeft:
            table.align === 'center' || table.align === 'right'
              ? 'auto'
              : table.indentPt !== undefined
                ? `${table.indentPt}pt`
                : undefined,
          marginRight:
            table.align === 'right'
              ? `${table.indentPt ?? 0}pt`
              : table.align === 'center'
                ? 'auto'
                : undefined,
          // A table-level fill shows through cells that have no shading of
          // their own, matching how Word paints tblPr/w:shd.
          background: table.background ? `#${table.background}` : undefined,
          // A perimeter-only direct border frames the table; the cells clear
          // their inside rules above so only this outer frame shows.
          border: table.border === 'outer' ? '1px solid currentColor' : undefined
        }}
      >
        {total && table.gridWidthsPt?.length === columns ? (
          <colgroup>
            {table.gridWidthsPt.map((width, index) => (
              <col key={index} style={{ width: `${(width / total) * 100}%` }} />
            ))}
          </colgroup>
        ) : null}
        {headerRowCount > 0 ? (
          <thead>{Array.from({ length: headerRowCount }, (_, row) => renderRow(row))}</thead>
        ) : null}
        <tbody>
          {Array.from({ length: rows - headerRowCount }, (_, offset) =>
            renderRow(headerRowCount + offset)
          )}
        </tbody>
      </table>
    </>
  );
}
