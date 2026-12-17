import type { ReactNode } from 'react';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { ContentState } from './ContentState';
import { StateIcon } from './StatusNotice';

type Status = { label: string; tone?: 'error' | 'warning'; busy?: boolean };
const vocabulary = {
  task: {
    queued: { label: '排队中' },
    running: { label: '进行中', busy: true },
    waiting: { label: '等你确认', tone: 'warning' },
    completed: { label: '已完成' },
    failed: { label: '失败', tone: 'error' },
    cancelled: { label: '已取消' }
  },
  capability: {
    available: { label: '可用' },
    connection: { label: '需要连接', tone: 'warning' },
    authorization: { label: '需要授权', tone: 'warning' },
    unavailable: { label: '不可用', tone: 'warning' }
  },
  sync: {
    synced: { label: '已同步' },
    syncing: { label: '同步中', busy: true },
    unsynced: { label: '未同步', tone: 'warning' }
  },
  load: {
    loading: { label: '读取中', busy: true },
    failed: { label: '读取失败', tone: 'error' },
    empty: { label: '没有内容' }
  },
  meeting: {
    录音中: { label: '录音中', busy: true },
    转写中: { label: '转写中', busy: true },
    已结束无语音: { label: '已结束无语音' },
    转写失败: { label: '转写失败', tone: 'error' },
    整理中: { label: '整理中', busy: true },
    已整理: { label: '已整理' },
    整理失败: { label: '整理失败', tone: 'error' },
    // Preserve real states between recording and analysis; never imply a result.
    录音已中断: { label: '录音已中断', tone: 'warning' },
    待整理: { label: '待整理' },
    已暂停: { label: '已暂停' }
  },
  device: {
    connected: { label: '已连接' },
    connecting: { label: '连接中', busy: true },
    confirmation: { label: '需要确认', tone: 'warning' },
    expired: { label: '许可已到期', tone: 'warning' },
    lan: { label: '仅局域网可用' },
    revoked: { label: '已撤销', tone: 'warning' },
    paired: { label: '已配对' },
    revoking: { label: '撤销待送达', tone: 'warning' },
    request_expired: { label: '连接请求已过期', tone: 'warning' },
    rejected: { label: '已拒绝连接', tone: 'warning' },
    unavailable: { label: '暂时无法连接', tone: 'warning' }
  },
  data: {
    ready: { label: '已接入' },
    indexing: { label: '索引中', busy: true },
    partial: { label: '部分可用', tone: 'warning' },
    removed: { label: '已移除' }
  }
} satisfies Record<string, Record<string, Status>>;

export type ProductStatusDomain = keyof typeof vocabulary;

/** Presentation only. Callers resolve status from authoritative domain facts. */
export function productStatusPresentation(domain: ProductStatusDomain, value: string): Status {
  const statuses: Record<string, Status> = vocabulary[domain];
  const status = Object.hasOwn(statuses, value) ? statuses[value]! : { label: '未知状态' };
  return { ...status, label: interfaceCopy(status.label) };
}

/** Inline rows remain quiet; content states expose loading/error semantics.
 * Reasons, timestamps and recovery actions belong to the caller's real resource. */
export function ProductStatus({
  domain,
  value,
  description,
  actions,
  icon,
  layout = 'inline',
  title
}: {
  domain: ProductStatusDomain;
  value: string;
  description?: ReactNode;
  actions?: ReactNode;
  icon?: ReactNode;
  layout?: 'inline' | 'section' | 'fill';
  /** Resource-specific empty states may replace the generic empty title. */
  title?: ReactNode;
}) {
  useInterfaceLanguage();
  const status = productStatusPresentation(domain, value);
  if (layout !== 'inline')
    return (
      <ContentState
        title={title ?? status.label}
        description={description}
        actions={actions}
        icon={icon}
        layout={layout}
        busy={status.busy}
        showBusyTitle={domain !== 'load'}
        tone={status.tone}
      />
    );
  return (
    <span className="product-status" data-product-status={`${domain}:${value}`}>
      {(status.tone || status.busy) && (
        <StateIcon
          tone={status.busy ? 'loading' : status.tone}
          size={domain === 'load' ? 18 : 14}
        />
      )}
      <span>{status.label}</span>
      {description && (
        <>
          {' '}
          · <span>{description}</span>
        </>
      )}
      {actions && <> {actions}</>}
    </span>
  );
}
