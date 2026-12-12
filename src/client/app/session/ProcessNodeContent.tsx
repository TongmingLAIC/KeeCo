import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Check, CircleAlert, CircleHelp, Clock3, Loader2, Pause } from 'lucide-react';
import type { ConversationNode } from '@keeco/session/conversation';
import type { SessionProcess } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import './conversation.css';

export function processStatusLabel(status: SessionProcess['status']): string {
  return interfaceCopy(
    {
      pending: '等待开始',
      running: '进行中',
      waiting: '等待处理',
      succeeded: '已完成',
      failed: '执行失败',
      cancelled: '已取消',
      unknown: '状态待确认'
    }[status]
  );
}
const icons = {
  pending: Clock3,
  running: Loader2,
  waiting: Pause,
  succeeded: Check,
  failed: CircleAlert,
  cancelled: Pause,
  unknown: CircleHelp
};

const kilobytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024))} KB`;

/** Context reductions report sizes and outcome as data, so every language reads them. */
function contextCompactionCopy(payload: unknown): { title: string; note?: string } | null {
  const facts = (payload as { compaction?: Record<string, unknown> } | null)?.compaction;
  if (!facts || typeof facts !== 'object') return null;
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const parts = count(facts.parts) ?? 0;
  if (facts.phase !== 'finished')
    return {
      title:
        parts > 1
          ? interfaceCopy('正在整理上下文（{{done}}/{{total}}）', {
              done: count(facts.completedParts) ?? 0,
              total: parts
            })
          : interfaceCopy('正在整理上下文')
    };
  if (facts.outcome !== 'compacted' && facts.outcome !== 'pruned')
    return {
      title: interfaceCopy(facts.outcome === 'failed' ? '上下文整理未完成' : '本次未整理上下文'),
      note: interfaceCopy('原始记录已保留，继续使用原有上下文。')
    };
  const before = count(facts.sourceBytes);
  const after = count(facts.resultBytes);
  return {
    title:
      before !== undefined && after !== undefined
        ? interfaceCopy('已整理上下文（{{before}} → {{after}}）', {
            before: kilobytes(before),
            after: kilobytes(after)
          })
        : interfaceCopy('已整理上下文'),
    ...(facts.trigger === 'overflow'
      ? { note: interfaceCopy('请求超出模型服务的上限，已整理较早的内容后继续。') }
      : {})
  };
}

/** A safe generic renderer survives unloading a business definition. */
export function ProcessNodeContent({
  node,
  detailsOnly = false
}: {
  node: ConversationNode;
  detailsOnly?: boolean;
}) {
  const p = node.process;
  const Icon = icons[p.status];
  const compaction = p.kind === 'context' ? contextCompactionCopy(node.item?.payload) : null;
  return (
    <div className="sess-process-node" data-state={p.status}>
      {!detailsOnly ? (
        <div className="sess-process-node-heading">
          <Icon
            size={14}
            aria-hidden
            className={p.status === 'running' ? 'sess-spinner' : undefined}
          />
          <span>{compaction?.title ?? p.title}</span>
          <span className="sess-process-node-status">{processStatusLabel(p.status)}</span>
        </div>
      ) : null}
      {p.summary ? <p className="sess-process-node-summary">{p.summary}</p> : null}
      {compaction?.note ? <p className="sess-process-node-summary">{compaction.note}</p> : null}
      {p.outcome === 'overridden' ? (
        <p>{interfaceCopy('配置已保存，当前被其他配置覆盖。')}</p>
      ) : null}
      {p.outcome === 'restart-required' ? <p>{interfaceCopy('配置已保存，重启后生效。')}</p> : null}
      {p.nextStep ? <p>{p.nextStep}</p> : null}
      {node.projectionError ? (
        <StatusNotice as="p" tone="warning" className="sess-muted">
          {interfaceCopy('专用展示暂不可用，正在显示已记录的状态。')}
        </StatusNotice>
      ) : null}
    </div>
  );
}
