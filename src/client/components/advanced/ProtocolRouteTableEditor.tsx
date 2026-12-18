import { Button, Select, Tooltip } from '@keeco/components/basic';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import {
  isValidProtocolRouteEdge,
  normalizeProtocolRouteProtocol,
  openProtocolRouteEdges,
  protocolRouteStrategyLabel
} from '@keeco/shared/domain';
import type { ProtocolRouteEdge, ProtocolRouteStrategy } from '@keeco/shared/api';
import { useState } from 'react';
import './ProtocolRouteTableEditor.css';

export interface ProtocolRouteVerifyRow {
  ingressProtocol: string;
  upstreamProtocol: string;
  status?: string;
  message?: string;
}

/** Optional table view filters; undefined fields mean "all". */
export interface ProtocolRouteFilterState {
  ingressProtocol?: string;
  upstreamProtocol?: string;
  strategy?: ProtocolRouteStrategy;
}

type RouteView = 'table' | 'card';

export function ProtocolRouteTableEditor({
  edges,
  disabled,
  verification,
  filters,
  onChange
}: {
  edges: ProtocolRouteEdge[];
  disabled?: boolean;
  verification?: readonly ProtocolRouteVerifyRow[] | null;
  filters?: ProtocolRouteFilterState;
  onChange: (edges: ProtocolRouteEdge[]) => void;
}) {
  useInterfaceLanguage();
  const openEdges = openProtocolRouteEdges(edges);
  const rejectedCount = edges.length - openEdges.length;
  const [showRejected, setShowRejected] = useState(false);
  // 两种布局由容器查询切换，隐藏布局中的下拉框仍会在 body 创建弹层并抢走焦点。
  const [editing, setEditing] = useState<{ key: string; view: RouteView }>();

  const visibleEdges = (showRejected ? edges : openEdges).filter(
    (edge) =>
      (!filters?.ingressProtocol || edge.ingressProtocol === filters.ingressProtocol) &&
      (!filters?.upstreamProtocol || edge.upstreamProtocol === filters.upstreamProtocol) &&
      (!filters?.strategy || edge.strategy === filters.strategy)
  );

  const applyPairStrategy = (
    pair: { ingressProtocol: string; upstreamProtocol: string },
    nextStrategy: ProtocolRouteStrategy
  ) => {
    onChange(
      edges.map((edge) => {
        const current = normalizedPair(edge.ingressProtocol, edge.upstreamProtocol);
        return current &&
          current.ingressProtocol === pair.ingressProtocol &&
          current.upstreamProtocol === pair.upstreamProtocol
          ? { ...pair, strategy: nextStrategy }
          : edge;
      })
    );
  };

  const rowHandlers = (edge: ProtocolRouteEdge, view: RouteView) => {
    const pair = normalizedPair(edge.ingressProtocol, edge.upstreamProtocol);
    const key = edgeKey(edge);
    return {
      editing: editing?.view === view && editing.key === key,
      onEdit: () => setEditing({ key, view }),
      onCancel: () => setEditing(undefined),
      onApply: (strategy: ProtocolRouteStrategy) => {
        if (pair) applyPairStrategy(pair, strategy);
        setEditing(undefined);
      }
    };
  };

  return (
    <div className="protocol-route-editor">
      <div className="protocol-route-table" role="table" aria-label={interfaceCopy('协议路由')}>
        <div className="protocol-route-row protocol-route-head" role="row">
          <span role="columnheader">{interfaceCopy('入口协议')}</span>
          <span role="columnheader">{interfaceCopy('上游协议')}</span>
          <span role="columnheader">
            <Tooltip title={strategyRulesHelp()}>
              <span className="protocol-route-strategy-help">{interfaceCopy('策略')}</span>
            </Tooltip>
          </span>
          <span role="columnheader">{interfaceCopy('验证')}</span>
          <span role="columnheader">{interfaceCopy('操作')}</span>
        </div>
        {visibleEdges.map((edge) => (
          <ProtocolRouteRow
            key={edgeKey(edge)}
            edge={edge}
            disabled={disabled}
            verification={verificationLabel(edge, verification)}
            {...rowHandlers(edge, 'table')}
          />
        ))}
      </div>

      <div className="protocol-route-cards">
        {visibleEdges.map((edge) => (
          <ProtocolRouteCard
            key={edgeKey(edge)}
            edge={edge}
            disabled={disabled}
            verification={verificationLabel(edge, verification)}
            {...rowHandlers(edge, 'card')}
          />
        ))}
      </div>

      <div className="protocol-route-summary">
        <p>
          {interfaceCopy('{{open}} 条开放路由 · 其余 {{rejected}} 组协议组合拒绝', {
            open: openEdges.length,
            rejected: rejectedCount
          })}
        </p>
        <Button type="text" onClick={() => setShowRejected((current) => !current)}>
          {showRejected ? interfaceCopy('只看开放路由') : interfaceCopy('查看全部协议组合')}
        </Button>
      </div>
    </div>
  );
}

/** 策略单元格：展示态是文案，编辑态是当行内联下拉（选项已按组合合法性过滤）。 */
function StrategyCell({
  edge,
  disabled,
  editing,
  onApply,
  onCancel
}: {
  edge: ProtocolRouteEdge;
  disabled?: boolean;
  editing: boolean;
  onApply: (strategy: ProtocolRouteStrategy) => void;
  onCancel: () => void;
}) {
  const pair = normalizedPair(edge.ingressProtocol, edge.upstreamProtocol);
  const open = pair ? validOpenStrategies(pair.ingressProtocol, pair.upstreamProtocol) : [];
  // 拒绝也是策略之一：开放策略之后附上拒绝，编辑行因此始终有真实可选项。
  const options = [...open, 'reject'] as ProtocolRouteStrategy[];
  if (!editing || open.length === 0) {
    return <>{protocolRouteStrategyLabel(edge.strategy)}</>;
  }
  return (
    <Select<ProtocolRouteStrategy>
      aria-label={interfaceCopy('策略')}
      className="protocol-route-strategy-select"
      size="small"
      autoFocus
      defaultOpen
      disabled={disabled}
      // 如实显示当前策略：antd 单选 Select 点选与当前值相同的项不触发 onChange，
      // 预设目标值会让“拒绝→开放”变成静默无操作，用户点不动。
      value={options.includes(edge.strategy) ? edge.strategy : open[0]}
      options={options.map((value) => ({ value, label: protocolRouteStrategyLabel(value) }))}
      onChange={onApply}
      // 未选择就失焦（点击他处/Esc）时放弃修改，不落任何数据变更。
      onBlur={onCancel}
    />
  );
}

function ProtocolRouteRow({
  edge,
  disabled,
  editing,
  verification,
  onEdit,
  onCancel,
  onApply
}: {
  edge: ProtocolRouteEdge;
  disabled?: boolean;
  editing: boolean;
  verification: string;
  onEdit: () => void;
  onCancel: () => void;
  onApply: (strategy: ProtocolRouteStrategy) => void;
}) {
  useInterfaceLanguage();
  return (
    <div className="protocol-route-row" role="row">
      <span role="cell">{edgeLabel(edge.ingressProtocol)}</span>
      <span role="cell">{edgeLabel(edge.upstreamProtocol)}</span>
      <div role="cell">
        <StrategyCell
          edge={edge}
          disabled={disabled}
          editing={editing}
          onApply={onApply}
          onCancel={onCancel}
        />
      </div>
      <span role="cell">{verification}</span>
      <span className="protocol-route-actions" role="cell">
        {editing ? (
          <Button type="text" disabled={disabled} onClick={onCancel}>
            {interfaceCopy('取消')}
          </Button>
        ) : (
          <Button type="text" disabled={disabled} onClick={onEdit}>
            {interfaceCopy('修改')}
          </Button>
        )}
      </span>
    </div>
  );
}

function ProtocolRouteCard({
  edge,
  disabled,
  editing,
  verification,
  onEdit,
  onCancel,
  onApply
}: {
  edge: ProtocolRouteEdge;
  disabled?: boolean;
  editing: boolean;
  verification: string;
  onEdit: () => void;
  onCancel: () => void;
  onApply: (strategy: ProtocolRouteStrategy) => void;
}) {
  useInterfaceLanguage();
  return (
    <article className="protocol-route-card">
      <p>
        <span>{interfaceCopy('入口协议')}</span>
        <strong>{edgeLabel(edge.ingressProtocol)}</strong>
      </p>
      <p>
        <span>{interfaceCopy('上游协议')}</span>
        <strong>{edgeLabel(edge.upstreamProtocol)}</strong>
      </p>
      <div className="protocol-route-card-strategy">
        <span>{interfaceCopy('策略')}</span>
        <div>
          <StrategyCell
            edge={edge}
            disabled={disabled}
            editing={editing}
            onApply={onApply}
            onCancel={onCancel}
          />
        </div>
      </div>
      <p>
        <span>{interfaceCopy('验证')}</span>
        <strong>{verification}</strong>
      </p>
      <div className="protocol-route-actions">
        {editing ? (
          <Button type="text" disabled={disabled} onClick={onCancel}>
            {interfaceCopy('取消')}
          </Button>
        ) : (
          <Button type="text" disabled={disabled} onClick={onEdit}>
            {interfaceCopy('修改')}
          </Button>
        )}
      </div>
    </article>
  );
}

function normalizedPair(ingress?: string, upstream?: string) {
  const ingressProtocol = normalizeProtocolRouteProtocol(ingress);
  const upstreamProtocol = normalizeProtocolRouteProtocol(upstream);
  if (!ingressProtocol || !upstreamProtocol) return null;
  return { ingressProtocol, upstreamProtocol };
}

/** 策略列头悬浮说明：开放策略的合法性规则。 */
function strategyRulesHelp() {
  return (
    <div className="protocol-route-strategy-rules">
      <p>{interfaceCopy('原生：同协议直连；openai.chat 与 ark.chat 共享线协议，互为原生')}</p>
      <p>
        {interfaceCopy('通路：跨协议转换，限五个生成式协议互转，或 embedding / video 的专用翻译对')}
      </p>
      <p>{interfaceCopy('拒绝：该协议组合不开放调用')}</p>
    </div>
  );
}

function validOpenStrategies(ingress?: string, upstream?: string): ProtocolRouteStrategy[] {
  const pair = normalizedPair(ingress, upstream);
  if (!pair) return [];
  return (['native', 'pass'] as const).filter((strategy) =>
    isValidProtocolRouteEdge({ ...pair, strategy })
  );
}

function edgeKey(edge: ProtocolRouteEdge) {
  return `${edge.ingressProtocol}\0${edge.upstreamProtocol}`;
}

function edgeLabel(protocol: string) {
  return normalizeProtocolRouteProtocol(protocol) ?? protocol;
}

function verificationLabel(
  edge: ProtocolRouteEdge,
  verification?: readonly ProtocolRouteVerifyRow[] | null
) {
  const pair = normalizedPair(edge.ingressProtocol, edge.upstreamProtocol);
  const match = verification?.find((item) => {
    const current = normalizedPair(item.ingressProtocol, item.upstreamProtocol);
    return (
      pair &&
      current &&
      current.ingressProtocol === pair.ingressProtocol &&
      current.upstreamProtocol === pair.upstreamProtocol
    );
  });
  if (!match || match.status === 'skipped') return interfaceCopy('未验证');
  if (match.status === 'ok') return interfaceCopy('通过');
  return match.message?.trim() || interfaceCopy('未通过');
}
