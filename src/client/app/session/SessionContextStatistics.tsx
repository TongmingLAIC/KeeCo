import { useEffect, useId, useRef, useState } from 'react';
import { ChartPie, X } from 'lucide-react';
import {
  contextCategoryKeys,
  sessionContextStatisticsSchema,
  type ContextCategory,
  type ModelContextStatistics,
  type SessionContextStatistics as Statistics
} from '@keeco/contracts';
import { Button } from '@keeco/components/basic/Controls';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { PickerPopover, PickerPopoverDialog } from '@keeco/components/basic/PickerPopover';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useSessionApi } from './SessionAccess';
import './SessionContextStatistics.css';

const labels: Record<ContextCategory, string> = {
  messages: '消息',
  systemTools: '系统工具',
  mcpTools: 'MCP 工具',
  skills: '技能',
  systemPrompt: '系统提示词',
  other: '其他'
};

/** Largest remainder keeps the displayed shares at exactly 100.0%. */
export function contextShares(statistics: ModelContextStatistics) {
  const sum = contextCategoryKeys.reduce((total, key) => total + statistics.categories[key], 0);
  if (!sum) return [];
  const rows = contextCategoryKeys.map((key) => {
    const share = (statistics.categories[key] / sum) * 1000;
    return {
      key,
      weight: statistics.categories[key],
      tenths: Math.floor(share),
      remainder: share % 1
    };
  });
  const remaining = 1000 - rows.reduce((total, row) => total + row.tenths, 0);
  [...rows]
    .sort((a, b) => b.remainder - a.remainder)
    .slice(0, remaining)
    .forEach((row) => row.tenths++);
  return rows.sort((a, b) => b.weight - a.weight);
}

/** Compact token counts: 12.7k, 128k, 980. */
export function tokenAmount(value: number) {
  if (value < 1000) return String(Math.round(value));
  const thousands = value / 1000;
  if (thousands >= 100) return `${Math.round(thousands)}k`;
  return `${Number(thousands.toFixed(1))}k`;
}

/** Shares under 3% fold into 其他 so sliver-wide segments stay readable. */
const minorShareTenths = 30;

export function contextDisplayRows(statistics: ModelContextStatistics) {
  const rows = contextShares(statistics);
  const minors = rows.filter((row) => row.key !== 'other' && row.tenths < minorShareTenths);
  if (!minors.length || minors.every((row) => !row.weight && !row.tenths)) return rows;
  const minorTenths = minors.reduce((total, row) => total + row.tenths, 0);
  const minorWeight = minors.reduce((total, row) => total + row.weight, 0);
  return rows
    .map((row) =>
      row.key === 'other'
        ? { ...row, weight: row.weight + minorWeight, tenths: row.tenths + minorTenths }
        : row
    )
    .filter((row) => row.key === 'other' || row.tenths >= minorShareTenths)
    .sort((a, b) => b.weight - a.weight);
}

export function ContextStatisticsContent({ data }: { data: Statistics }) {
  useInterfaceLanguage();
  const statistics = data.latest?.statistics;
  const rows = statistics ? contextDisplayRows(statistics) : [];
  /** Tone index follows share rank: the largest share takes the darkest neutral. */
  const toneByCategory = new Map(rows.map((row, index) => [row.key, Math.min(index + 1, 6)]));
  const percent = (value: number) =>
    new Intl.NumberFormat(interfaceLocale(), {
      style: 'percent',
      maximumFractionDigits: 1
    }).format(value);
  const { cache } = data;
  // Provider-reported input tokens of the latest request are the used part of
  // the window; the byte estimate only splits that part, so the bar never
  // claims the whole window is full.
  const used = data.latest?.inputTokens ?? null;
  const window = statistics?.contextWindowTokens ?? null;
  const occupancy =
    used !== null && window !== null && window > 0 ? Math.min(used / window, 1) : null;
  const shareOf = (tenths: number) =>
    occupancy === null ? tenths / 1000 : (tenths / 1000) * occupancy;
  return (
    <>
      <div className="sess-context-heading">
        <span>{interfaceCopy('分类占比')}</span>
        <span className="sess-context-basis">{interfaceCopy('估算')}</span>
      </div>
      {used !== null && (
        <div className="sess-context-usage">
          <span>{interfaceCopy('已用')}</span>
          <strong>
            {window === null
              ? tokenAmount(used)
              : interfaceCopy('{{used}} / {{total}}', {
                  used: tokenAmount(used),
                  total: tokenAmount(window)
                })}
          </strong>
          {occupancy !== null && <span>{percent(occupancy)}</span>}
        </div>
      )}
      {rows.length ? (
        <>
          <div className="sess-context-bar" aria-hidden="true">
            {rows
              .filter((row) => row.weight > 0)
              .map((row) => (
                <span
                  key={row.key}
                  className={`sess-context-tone-${toneByCategory.get(row.key)}`}
                  style={{
                    flexGrow:
                      occupancy === null ? row.weight : Math.max(row.tenths * occupancy, 0.001)
                  }}
                />
              ))}
            {occupancy !== null && occupancy < 1 && (
              <span
                className="sess-context-free"
                style={{ flexGrow: Math.max((1 - occupancy) * 1000, 0.001) }}
              />
            )}
          </div>
          <dl className="sess-context-categories">
            {rows.map((row) => (
              <div key={row.key}>
                <dt>
                  <span
                    className={`sess-context-dot sess-context-tone-${toneByCategory.get(row.key)}`}
                    aria-hidden="true"
                  />
                  {interfaceCopy(labels[row.key])}
                </dt>
                <dd>{percent(shareOf(row.tenths))}</dd>
              </div>
            ))}
            {occupancy !== null && occupancy < 1 && (
              <div>
                <dt>
                  <span className="sess-context-dot sess-context-free" aria-hidden="true" />
                  {interfaceCopy('未占用')}
                </dt>
                <dd>{percent(1 - occupancy)}</dd>
              </div>
            )}
          </dl>
          {statistics?.unmeasuredMedia && (
            <p className="sess-context-caption">
              {interfaceCopy('本次请求包含图片、音频或文件；占比未包含这些内容的模型 token 用量。')}
            </p>
          )}
        </>
      ) : (
        <p className="sess-context-empty">
          {interfaceCopy(
            data.latest
              ? '这次请求没有分类记录，后续请求会自动记录。'
              : '完成一次模型请求后，即可查看上下文构成。'
          )}
        </p>
      )}
      <div className="sess-context-cache">
        <div className="sess-context-heading">
          <span>{interfaceCopy('平均缓存命中率')}</span>
          <span className="sess-context-basis">
            {cache.reportedCalls
              ? interfaceCopy('按{{reported}}/{{total}}', {
                  reported: cache.reportedCalls,
                  total: cache.eligibleCalls
                })
              : interfaceCopy('暂无数据')}
          </span>
        </div>
        {cache.hitRate !== null && (
          <div
            className={`sess-context-cache-meter${cache.hitRate === 0 ? ' sess-context-cache-meter-zero' : ''}`}
            aria-hidden="true"
          >
            <span
              className="sess-context-cache-meter-fill"
              style={{
                width: `${Math.round(Math.min(Math.max(cache.hitRate, 0), 1) * 100)}%`
              }}
            />
          </div>
        )}
        <div className="sess-context-cache-value">
          <span>{interfaceCopy('本会话')}</span>
          <strong>{cache.hitRate === null ? '—' : percent(cache.hitRate)}</strong>
        </div>
      </div>
    </>
  );
}

export function SessionContextStatistics({
  sessionId,
  onOpenChange
}: {
  sessionId: string | undefined;
  onOpenChange?: (open: boolean) => void;
}) {
  useInterfaceLanguage();
  const api = useSessionApi();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open || !onOpenChange) return;
    onOpenChange(true);
    return () => onOpenChange(false);
  }, [open, onOpenChange]);
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<{
    sessionId: string;
    api: typeof api;
    data?: Statistics;
    failed?: boolean;
  }>();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const heading = useId();
  const current = loaded?.api === api && loaded.sessionId === sessionId ? loaded : undefined;
  const dismiss = () => {
    setOpen(false);
    trigger.current?.focus();
  };

  useEffect(() => {
    if (!open || !sessionId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = async () => {
      try {
        const result = await api.getSessionContextStatistics(sessionId, controller.signal);
        const data = sessionContextStatisticsSchema.parse(result);
        if (!controller.signal.aborted) setLoaded({ sessionId, api, data });
      } catch {
        if (!controller.signal.aborted) setLoaded({ sessionId, api, failed: true });
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => {
            void refresh();
          }, 5000);
      }
    };
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [api, sessionId, open, retry]);

  return (
    <PickerPopover
      open={open}
      onOpenChange={setOpen}
      trigger="click"
      placement="topRight"
      align={{ overflow: { shiftY: true } }}
      afterOpenChange={(visible) => {
        if (visible) panel.current?.focus();
      }}
      content={
        <PickerPopoverDialog
          className="sess-context-statistics"
          aria-labelledby={heading}
          onDismiss={dismiss}
        >
          <div ref={panel} tabIndex={-1} className="sess-context-panel">
            <header>
              <h3 id={heading}>{interfaceCopy('上下文统计')}</h3>
              <Button
                aria-label={interfaceCopy('关闭上下文统计')}
                onClick={dismiss}
                icon={<X size={16} aria-hidden />}
              />
            </header>
            {!sessionId ? (
              <p className="sess-context-empty">
                {interfaceCopy('完成一次模型请求后，即可查看上下文构成。')}
              </p>
            ) : current?.failed ? (
              <StatusNotice tone="error" role="alert" className="sess-context-empty">
                <p>{interfaceCopy('上下文统计加载失败，请重试。')}</p>
                <Button onClick={() => setRetry((value) => value + 1)}>
                  {interfaceCopy('重试')}
                </Button>
              </StatusNotice>
            ) : current?.data ? (
              <ContextStatisticsContent data={current.data} />
            ) : (
              <p className="sess-context-empty" role="status">
                {interfaceCopy('正在读取上下文统计…')}
              </p>
            )}
          </div>
        </PickerPopoverDialog>
      }
    >
      <Button
        ref={trigger}
        htmlType="button"
        className="sess-context-trigger"
        icon={<ChartPie size={17} aria-hidden="true" />}
        aria-label={interfaceCopy('上下文统计')}
        title={interfaceCopy('上下文统计')}
        aria-haspopup="dialog"
        aria-expanded={open}
        onKeyDown={(event) => {
          if (event.key === 'Escape') dismiss();
        }}
      />
    </PickerPopover>
  );
}
