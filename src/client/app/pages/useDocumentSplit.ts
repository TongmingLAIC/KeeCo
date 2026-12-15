import { useCallback, useLayoutEffect, useState, type CSSProperties } from 'react';

export function documentSplitSize(available: number, ratio?: number) {
  const stacked = available < 800;
  const min = stacked ? available : 360;
  const max = stacked ? available : available - 320;
  const desired =
    ratio === undefined
      ? available - Math.min(400, Math.max(320, available * 0.25))
      : available * ratio;
  return { stacked, min, max, width: Math.round(Math.min(max, Math.max(min, desired))) };
}

/** One split around the entire conversation; its children use their existing responsive layout. */
export function useDocumentSplit(
  open: boolean,
  documentSide: 'left' | 'right' = 'left',
  preserveRatio = false,
  layout?: { ratio?: number; onRatioChange: (ratio?: number) => void }
) {
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [available, setAvailable] = useState(0);
  const [ratio, setRatio] = useState<number>();
  useLayoutEffect(() => {
    if (!open || preserveRatio) return;
    setRatio(undefined);
  }, [open, preserveRatio]);
  useLayoutEffect(() => {
    if (!open || !root) return;
    const measure = () => setAvailable(root.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [open, root]);
  const selectedRatio = layout ? layout.ratio : ratio;
  const updateRatio = layout?.onRatioChange ?? setRatio;
  const size = documentSplitSize(
    available,
    // Right-side workspaces default to 45% so the conversation keeps at
    // least 55% of the split; a stored user ratio (passed via `layout`)
    // always wins over this default.
    selectedRatio ?? (documentSide === 'right' ? 0.45 : undefined)
  );
  const onResize = useCallback(
    (width: number) => {
      if (available > 0) updateRatio(Math.min(1, Math.max(0, width / available)));
    },
    [available, updateRatio]
  );
  const onReset = useCallback(() => updateRatio(undefined), [updateRatio]);
  const mode = open ? (available > 0 && size.stacked ? 'stacked' : 'split') : undefined;
  const style: CSSProperties | undefined = !open
    ? undefined
    : {
        gridTemplateColumns:
          mode === 'stacked'
            ? 'minmax(0, 1fr)'
            : documentSide === 'right'
              ? 'minmax(0, 1fr) var(--agent-home-doc-track, 45%)'
              : 'var(--agent-home-doc-track, 75%) minmax(0, 1fr)',
        gridTemplateRows: mode === 'stacked' ? 'minmax(0, 1.2fr) minmax(0, 1fr)' : 'minmax(0, 1fr)',
        ['--agent-home-doc-track' as string]: available
          ? `${size.width}px`
          : documentSide === 'right'
            ? '45%'
            : '75%'
      };
  return {
    ref: setRoot,
    style,
    mode,
    resize:
      mode === 'split'
        ? {
            ...size,
            onResize,
            onReset,
            edge: documentSide === 'right' ? ('left' as const) : ('right' as const)
          }
        : undefined
  };
}
