import { useEffect, useRef, useState } from 'react';
import { Pause, Play, RotateCw } from 'lucide-react';
import { Button, Tooltip } from '@keeco/components/basic';
import './monitorControls.css';

/** A text filter that follows typing locally and writes its URL parameter after a pause. */
export function useDebouncedParam(value: string, apply: (next: string) => void, delay = 300) {
  const [draft, setDraft] = useState(value);
  const [synced, setSynced] = useState(value);
  const applyRef = useRef(apply);
  useEffect(() => {
    applyRef.current = apply;
  });
  if (value !== synced) {
    setSynced(value);
    setDraft(value);
  }
  useEffect(() => {
    if (draft === value) return;
    const timer = setTimeout(() => applyRef.current(draft), delay);
    return () => clearTimeout(timer);
  }, [draft, value, delay]);
  return [draft, setDraft] as const;
}

export function RefreshControl({
  seconds,
  updatedAt,
  paused,
  failed = false,
  refreshing = false,
  onTogglePause,
  onRefresh
}: {
  seconds: number;
  updatedAt?: number | string;
  paused: boolean;
  failed?: boolean;
  refreshing?: boolean;
  onTogglePause: () => void;
  onRefresh: () => void;
}) {
  const at = updatedAt ? new Date(updatedAt) : undefined;
  const time =
    at && !Number.isNaN(at.getTime())
      ? at.toLocaleTimeString('zh-CN', { hour12: false })
      : undefined;
  const cadence = paused ? '自动刷新已暂停' : `每 ${seconds} 秒自动刷新`;
  const state = failed ? '刷新失败' : paused ? '已暂停' : '';
  const toggleLabel = paused ? '恢复自动刷新' : '暂停自动刷新';
  return (
    <>
      <span className="monitor-refresh-state" data-failed={failed || undefined} title={cadence}>
        {[state, time ? `更新于 ${time}` : ''].filter(Boolean).join(' · ')}
      </span>
      <Tooltip title={toggleLabel}>
        <Button
          type="text"
          aria-label={toggleLabel}
          icon={paused ? <Play size={14} aria-hidden /> : <Pause size={14} aria-hidden />}
          onClick={onTogglePause}
        />
      </Tooltip>
      <Button icon={<RotateCw size={14} aria-hidden />} loading={refreshing} onClick={onRefresh}>
        刷新
      </Button>
    </>
  );
}
