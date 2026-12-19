import { useLayoutEffect, useRef, useState } from 'react';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import type { XlsxSheet } from '@keeco/shared/api/types/office';
import { sheetColumnName } from './officeSheetEditing';

/** Stored chart previews share the worksheet coordinate system and zoom. */
export function OfficeSheetCharts({
  sheet,
  rowStart,
  columnStart,
  onMove,
  onDelete
}: {
  sheet: XlsxSheet;
  rowStart: number;
  columnStart: number;
  onDelete?: (chartId: string) => Promise<boolean>;
  onMove?: (chartId: string, deltaX: number, deltaY: number) => Promise<boolean>;
}) {
  const [selected, setSelected] = useState<string>();
  const moving = useRef<
    | { chartId: string; remove?: (chartId: string) => Promise<boolean>; deleteRequested: boolean }
    | undefined
  >(undefined);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState<{ chartId: string; left: number; top: number }>();
  const drag = useRef<
    | {
        chartId: string;
        pointerId: number;
        x: number;
        y: number;
        left: number;
        top: number;
        scale: number;
        dx: number;
        dy: number;
      }
    | undefined
  >(undefined);
  const columnWidth = (column: number) =>
    Math.max(
      40,
      (sheet.columnWidths?.[sheetColumnName(column)] ?? sheet.defaultColumnWidth ?? 8.43) * 7 + 5
    );
  const rowHeight = (row: number) =>
    Math.max(1, ((sheet.rowHeights?.[row] ?? sheet.defaultRowHeight ?? 15) * 4) / 3);
  // A hidden row or column never renders, so it takes no room in the grid; the
  // chart's stored cell offset must skip it or the overlay drifts from the grid.
  const hiddenRows = new Set(sheet.hiddenRows ?? []);
  const hiddenColumns = new Set(sheet.hiddenColumns ?? []);
  // Browser table layout can enlarge cells beyond their stored XLSX dimensions.
  // Convert each traversed cell separately so persisted markers match the drop point.
  const documentDelta = (chartId: string, dx: number, dy: number) => {
    const host = layer.current?.parentElement;
    const table = host?.querySelector('table') as HTMLTableElement | null;
    const image = Array.from(layer.current?.querySelectorAll('img') ?? []).find(
      (item) => item.dataset.officeChart === chartId
    );
    if (!host || !table || !image) return { dx, dy };
    const scale = table.getBoundingClientRect().width / table.offsetWidth || 1;
    const origin = host.getBoundingClientRect();
    const imageBounds = image.getBoundingClientRect();
    const coordinate = (position: number, horizontal: boolean) => {
      const nodes = horizontal
        ? Array.from(table.querySelectorAll('thead th')).slice(1)
        : Array.from(table.querySelectorAll('tbody tr'));
      let total = 0;
      for (let index = 0; index < nodes.length; index++) {
        const bounds = nodes[index]!.getBoundingClientRect();
        const start =
          ((horizontal ? bounds.left : bounds.top) - (horizontal ? origin.left : origin.top)) /
          scale;
        const actual = (horizontal ? bounds.width : bounds.height) / scale;
        const stored = horizontal ? columnWidth(columnStart + index) : rowHeight(rowStart + index);
        if (actual > 0 && (position < start + actual || index === nodes.length - 1))
          return total + ((position - start) * stored) / actual;
        total += stored;
      }
      return position;
    };
    // During a drag the image already shows the preview, so recover its start.
    const left =
      dragOrigin.current?.chartId === chartId
        ? dragOrigin.current.left
        : (imageBounds.left - origin.left) / scale;
    const top =
      dragOrigin.current?.chartId === chartId
        ? dragOrigin.current.top
        : (imageBounds.top - origin.top) / scale;
    return {
      dx: coordinate(left + dx, true) - coordinate(left, true),
      dy: coordinate(top + dy, false) - coordinate(top, false)
    };
  };
  const dragOrigin = useRef<{ chartId: string; left: number; top: number } | undefined>(undefined);
  const move = async (chartId: string, dx: number, dy: number) => {
    if (!onMove || saving) return;
    const operation = { chartId, remove: onDelete, deleteRequested: false };
    moving.current = operation;
    setSaving(true);
    try {
      const delta = documentDelta(chartId, dx, dy);
      const saved = await onMove(chartId, delta.dx, delta.dy);
      if (saved && operation.deleteRequested && operation.remove) {
        if (await operation.remove(chartId)) setSelected(undefined);
      }
    } finally {
      moving.current = undefined;
      setSaving(false);
      setPreview(undefined);
      dragOrigin.current = undefined;
    }
  };
  const layer = useRef<HTMLSpanElement>(null);
  const [positions, setPositions] = useState<
    Array<{ left: number; top: number; width: number; height: number } | undefined>
  >([]);
  useLayoutEffect(() => {
    if (!sheet.charts?.length) return;
    const host = layer.current?.parentElement;
    const table = host?.querySelector('table');
    if (!host || !table) return;
    const measure = () => {
      const origin = host.getBoundingClientRect();
      const scale = table.getBoundingClientRect().width / (table as HTMLElement).offsetWidth || 1;
      const next = (sheet.charts ?? []).map((chart) => {
        const cell = table.querySelector(
          `[data-focus-cell="${sheetColumnName(chart.column)}${chart.row}"]`
        );
        if (!cell) return undefined;
        const bounds = cell.getBoundingClientRect();
        return {
          left: (bounds.left - origin.left) / scale,
          top: (bounds.top - origin.top) / scale,
          width: bounds.width / scale,
          height: bounds.height / scale
        };
      });
      setPositions(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(table);
    return () => observer.disconnect();
  }, [sheet, rowStart, columnStart]);
  return (
    <span ref={layer} style={{ display: 'contents' }}>
      {sheet.charts?.map((chart, index) => {
        if (!chart.svg) return null;
        let left = 44;
        for (
          let column = Math.min(columnStart, chart.column);
          column < Math.max(columnStart, chart.column);
          column++
        ) {
          if (hiddenColumns.has(sheetColumnName(column))) continue;
          left += columnStart <= chart.column ? columnWidth(column) : -columnWidth(column);
        }
        let top = 27;
        for (let row = Math.min(rowStart, chart.row); row < Math.max(rowStart, chart.row); row++) {
          if (hiddenRows.has(row)) continue;
          top += rowStart <= chart.row ? rowHeight(row) : -rowHeight(row);
        }
        left =
          (positions[index]?.left ?? left) +
          ((chart.offsetX ?? 0) * (positions[index]?.width ?? columnWidth(chart.column))) /
            columnWidth(chart.column);
        top =
          (positions[index]?.top ?? top) +
          ((chart.offsetY ?? 0) * (positions[index]?.height ?? rowHeight(chart.row))) /
            rowHeight(chart.row);
        const movable = Boolean(onMove && !saving);
        return (
          <img
            key={chart.chartId}
            data-office-chart={chart.chartId}
            alt={
              chart.dataSourceDeleted?.length || chart.titleSourceDeleted
                ? `${chart.title || chart.name}（${interfaceCopy('数据源已删除')}：${[...(chart.titleSourceDeleted ? [interfaceCopy('标题')] : []), ...(chart.dataSourceDeleted ?? [])].join('、')}）`
                : chart.title || chart.name
            }
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(chart.svg)}`}
            draggable={false}
            tabIndex={
              onMove || onDelete || moving.current?.chartId === chart.chartId ? 0 : undefined
            }
            onFocus={() => setSelected(chart.chartId)}
            onBlur={() => {
              setSelected(undefined);
              if (moving.current) moving.current.deleteRequested = false;
            }}
            onClick={() => {
              if (onMove || onDelete) setSelected(chart.chartId);
            }}
            aria-disabled={onMove ? saving : undefined}
            aria-keyshortcuts={
              [onMove ? 'ArrowLeft ArrowRight ArrowUp ArrowDown' : '', onDelete ? 'Delete' : '']
                .filter(Boolean)
                .join(' ') || undefined
            }
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setSelected(undefined);
                if (moving.current) moving.current.deleteRequested = false;
                return;
              }
              if (
                event.key === 'Delete' &&
                selected === chart.chartId &&
                moving.current?.chartId === chart.chartId &&
                moving.current.remove &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey
              ) {
                event.preventDefault();
                event.stopPropagation();
                moving.current.deleteRequested = true;
                return;
              }
              if (
                event.key === 'Delete' &&
                selected === chart.chartId &&
                onDelete &&
                !saving &&
                !drag.current &&
                !event.altKey &&
                !event.ctrlKey &&
                !event.metaKey
              ) {
                event.preventDefault();
                event.stopPropagation();
                setSaving(true);
                void onDelete(chart.chartId)
                  .then((saved) => {
                    if (saved) setSelected(undefined);
                  })
                  .finally(() => setSaving(false));
                return;
              }
              if (!movable || event.altKey || event.ctrlKey || event.metaKey) return;
              const step = event.shiftKey ? 10 : 1;
              const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
              const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
              if (!dx && !dy) return;
              event.preventDefault();
              event.stopPropagation();
              void move(chart.chartId, dx, dy);
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return;
              if (onMove || onDelete) {
                event.stopPropagation();
                event.currentTarget.focus();
                setSelected(chart.chartId);
              }
              if (!movable || drag.current) return;
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.focus();
              event.currentTarget.setPointerCapture(event.pointerId);
              const table = layer.current?.parentElement?.querySelector(
                'table'
              ) as HTMLTableElement | null;
              const scale = table
                ? table.getBoundingClientRect().width / table.offsetWidth || 1
                : 1;
              dragOrigin.current = { chartId: chart.chartId, left, top };
              drag.current = {
                chartId: chart.chartId,
                pointerId: event.pointerId,
                x: event.clientX,
                y: event.clientY,
                left,
                top,
                scale,
                dx: 0,
                dy: 0
              };
            }}
            onPointerMove={(event) => {
              const current = drag.current;
              if (!current || current.pointerId !== event.pointerId) return;
              event.stopPropagation();
              current.dx = Math.max(
                -1_000_000,
                Math.min(1_000_000, (event.clientX - current.x) / current.scale)
              );
              current.dy = Math.max(
                -1_000_000,
                Math.min(1_000_000, (event.clientY - current.y) / current.scale)
              );
              setPreview({
                chartId: current.chartId,
                left: current.left + current.dx,
                top: current.top + current.dy
              });
            }}
            onPointerUp={(event) => {
              const current = drag.current;
              if (!current || current.pointerId !== event.pointerId) return;
              event.stopPropagation();
              drag.current = undefined;
              event.currentTarget.releasePointerCapture(event.pointerId);
              if (Math.abs(current.dx) + Math.abs(current.dy) < 2) {
                setPreview(undefined);
                dragOrigin.current = undefined;
                return;
              }
              void move(current.chartId, current.dx, current.dy);
            }}
            onPointerCancel={() => {
              drag.current = undefined;
              dragOrigin.current = undefined;
              setPreview(undefined);
            }}
            onLostPointerCapture={() => {
              if (drag.current) {
                drag.current = undefined;
                dragOrigin.current = undefined;
                setPreview(undefined);
              }
            }}
            width={560}
            height={300}
            style={{
              position: 'absolute',
              outline:
                selected === chart.chartId
                  ? '2px solid var(--ant-color-primary, Highlight)'
                  : undefined,
              outlineOffset: 2,
              left: preview?.chartId === chart.chartId ? preview.left : left,
              top: preview?.chartId === chart.chartId ? preview.top : top,
              cursor: movable ? (preview ? 'grabbing' : 'grab') : undefined,
              touchAction: onMove ? 'none' : undefined
            }}
          />
        );
      })}
    </span>
  );
}
