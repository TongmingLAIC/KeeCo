import type { ModelRoutingRecord } from '@keeco/contracts';
import { Button, ContentState, LoadFailure } from '@keeco/components/basic';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { formatDateTime } from '@keeco/shared/dateTime';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { ArrowLeft, ChevronDown, RefreshCw } from 'lucide-react';
import { Link } from 'react-router-dom';
import { modelRoutingManagement } from '../public.js';
import { useModelRoutingRecords } from './routingSettings';
import { modelRoutingReasonExplanation, modelRoutingReasonLabel } from './routingPresentation';
import './modelRoutingRecords.css';

const roles: Record<string, string> = {
  main: '主任务',
  worker: '子任务',
  summary: '摘要',
  classification: '分类',
  verification: '验证'
};

function recordedName(record: ModelRoutingRecord, key: string) {
  const names = record.snapshot?.modelNames;
  return (
    (names && Object.hasOwn(names, key) ? names[key] : undefined) ??
    (key === record.applied.key ? record.modelRoute?.selectedModel : undefined) ??
    key
  );
}

function cost(value: number | null | undefined, currency: string | undefined) {
  if (value === undefined) return copy('未记录');
  if (value === null) return copy('无法估算');
  if (!currency) return copy('币种未记录');
  return `${new Intl.NumberFormat(interfaceLocale(), { maximumFractionDigits: 12 }).format(value / 1_000_000)} ${currency}`;
}

function RoutingRecord({ record }: { record: ModelRoutingRecord }) {
  const { snapshot, selected, applied } = record;
  const mode =
    record.mode === 'off'
      ? copy('关闭')
      : record.mode === 'observe'
        ? copy('仅观察')
        : record.mode === 'auto'
          ? copy('自动')
          : copy('其他模式');
  const strategy = selected.receipt;
  const strategyName =
    strategy?.id === 'model.priority'
      ? copy('按我的顺序')
      : strategy?.id === 'model.role-cost'
        ? copy('按预计费用')
        : copy('其他策略');
  const explanation = modelRoutingReasonExplanation(selected.reason);
  const defaultName = snapshot
    ? recordedName(record, snapshot.defaultKey)
    : (record.modelRoute?.defaultModel ?? copy('未记录'));
  return (
    <Disclosure className="model-routing-record">
      <Disclosure.Summary className="model-routing-record-trigger">
        <span className="model-routing-record-summary">
          <span className="model-routing-record-result">
            <strong>
              {copy('采用模型')} · {recordedName(record, applied.key)}
            </strong>
            <span>{modelRoutingReasonLabel(selected.reason)}</span>
            {record.mode === 'observe' && (
              <span>{copy('建议：{{model}}', { model: recordedName(record, selected.key) })}</span>
            )}
          </span>
          <span className="model-routing-record-meta">
            <time dateTime={record.createdAt}>{formatDateTime(record.createdAt)}</time>
            <span>{mode}</span>
          </span>
          <span className="model-routing-record-affordance">
            <span className="model-routing-record-show">{copy('查看详情')}</span>
            <span className="model-routing-record-hide">{copy('收起')}</span>
            <ChevronDown size={16} aria-hidden />
          </span>
        </span>
      </Disclosure.Summary>
      <div className="model-routing-record-detail">
        {record.mode === 'observe' && <p>{copy('仅观察模式记录建议，任务仍采用默认模型。')}</p>}
        {explanation && <p>{explanation}</p>}
        {!snapshot && (
          <p className="model-routing-record-note">
            {copy('此历史记录没有完整决策快照。未记录的信息不会用当前模型或配置补全。')}
          </p>
        )}
        <div className="model-routing-record-section">
          <h3>{copy('模型与原因')}</h3>
          <dl className="model-routing-record-facts">
            <div>
              <dt>{copy('默认模型')}</dt>
              <dd>{defaultName}</dd>
            </div>
            <div>
              <dt>{copy('建议模型')}</dt>
              <dd>{recordedName(record, selected.key)}</dd>
            </div>
            <div>
              <dt>{copy('采用模型')}</dt>
              <dd>{recordedName(record, applied.key)}</dd>
            </div>
            <div>
              <dt>{copy('决策原因')}</dt>
              <dd>
                {modelRoutingReasonLabel(selected.reason)} <small>{selected.reason}</small>
              </dd>
            </div>
            <div>
              <dt>{copy('采用原因')}</dt>
              <dd>
                {modelRoutingReasonLabel(applied.reason)} <small>{applied.reason}</small>
              </dd>
            </div>
          </dl>
        </div>
        <div className="model-routing-record-section">
          <h3>{copy('策略与配置')}</h3>
          <dl className="model-routing-record-facts">
            <div>
              <dt>{copy('工作模式')}</dt>
              <dd>{mode}</dd>
            </div>
            <div>
              <dt>{copy('决策策略')}</dt>
              <dd>
                {strategy ? (
                  <>
                    {strategyName}
                    <small>
                      {strategy.id} · {copy('版本')} {strategy.version}
                    </small>
                  </>
                ) : (
                  copy('未记录')
                )}
              </dd>
            </div>
            <div>
              <dt>{copy('策略评估耗时')}</dt>
              <dd>
                {strategy?.elapsedMs === undefined
                  ? copy('未记录')
                  : copy('{{value}} 毫秒', { value: strategy.elapsedMs })}
              </dd>
            </div>
            {snapshot && (
              <>
                <div>
                  <dt>{copy('配置版本')}</dt>
                  <dd>{snapshot.settingsRevision}</dd>
                </div>
                <div>
                  <dt>{copy('任务角色')}</dt>
                  <dd>
                    {Object.hasOwn(roles, snapshot.role)
                      ? copy(roles[snapshot.role]!)
                      : copy('其他角色')}
                  </dd>
                </div>
                {strategy?.id === 'model.role-cost' && (
                  <div>
                    <dt>{copy('节省阈值')}</dt>
                    <dd>
                      {new Intl.NumberFormat(interfaceLocale(), {
                        style: 'percent',
                        maximumFractionDigits: 5
                      }).format(snapshot.minimumSavingsRatio)}
                    </dd>
                  </div>
                )}
                <div>
                  <dt>{copy('估算输入 token')}</dt>
                  <dd>
                    {snapshot.inputTokens}
                    {snapshot.inputEstimateMethod === 'utf8-bytes' && (
                      <small>{copy('按 UTF-8 字节数估算，并非实际 token 用量。')}</small>
                    )}
                  </dd>
                </div>
                <div>
                  <dt>{copy('比较用输出 token')}</dt>
                  <dd>{snapshot.outputTokens}</dd>
                </div>
              </>
            )}
          </dl>
        </div>
        <div className="model-routing-record-section">
          <h3>{copy('估算费用')}</h3>
          <dl className="model-routing-record-facts">
            <div>
              <dt>{copy('默认模型估算费用')}</dt>
              <dd>{cost(snapshot?.defaultEstimatedCostMicros, snapshot?.currency)}</dd>
            </div>
            <div>
              <dt>{copy('建议模型估算费用')}</dt>
              <dd>{cost(selected.estimatedCostMicros, snapshot?.currency)}</dd>
            </div>
            <div>
              <dt>{copy('采用模型估算费用')}</dt>
              <dd>{cost(applied.estimatedCostMicros, snapshot?.currency)}</dd>
            </div>
          </dl>
        </div>
        {snapshot && (
          <section className="model-routing-record-section" aria-label={copy('决策输入')}>
            <h3>{copy('决策输入')}</h3>
            <p>{copy('以下为当时送入路由检查的模型，不代表全部通过检查。')}</p>
            <p>
              {copy('所需能力')} ·{' '}
              {snapshot.requiredCapabilities.join(' / ') || copy('无额外能力要求')}
            </p>
            <ol className="model-routing-record-candidates">
              {snapshot.candidates.map((candidate) => (
                <li key={candidate.key}>
                  <strong>{recordedName(record, candidate.key)}</strong>
                  <span>
                    {copy('上下文容量')} · {candidate.contextWindowTokens ?? copy('未记录')} ·{' '}
                    {copy('最大输出')} · {candidate.maxOutputTokens ?? copy('未记录')}
                  </span>
                  <span>
                    {copy('模型能力')} · {candidate.capabilities.join(' / ') || copy('无声明能力')}
                  </span>
                  <small>{candidate.key}</small>
                </li>
              ))}
            </ol>
            <h3>{copy('配置的候选顺序')}</h3>
            <ol className="model-routing-record-order">
              {snapshot.orderedKeys.map((key) => (
                <li key={key}>
                  {recordedName(record, key)}
                  {!snapshot.candidates.some((candidate) => candidate.key === key) && (
                    <> · {copy('本次未进入路由检查')}</>
                  )}
                </li>
              ))}
            </ol>
          </section>
        )}
        <div className="model-routing-record-section">
          <h3>{copy('模型标识')}</h3>
          <dl className="model-routing-record-facts">
            <div>
              <dt>{copy('建议模型标识')}</dt>
              <dd>{selected.key}</dd>
            </div>
            <div>
              <dt>{copy('采用模型标识')}</dt>
              <dd>{applied.key}</dd>
            </div>
          </dl>
        </div>
      </div>
    </Disclosure>
  );
}

export function ModelRoutingRecords({ subjectId }: { subjectId?: string }) {
  const query = useModelRoutingRecords(subjectId);
  return (
    <section className="model-routing-records" aria-label={copy('路由记录')}>
      <header className="model-routing-records-header">
        <h2>{copy('路由记录')}</h2>
        <div className="model-routing-records-actions">
          <Link className="model-routing-records-back" to={modelRoutingManagement.href}>
            <ArrowLeft size={16} aria-hidden />
            {copy('返回路由配置')}
          </Link>
          <Button
            variant="outlined"
            icon={<RefreshCw size={16} aria-hidden />}
            loading={query.isFetching}
            onClick={() => void query.refetch()}
          >
            {copy('刷新')}
          </Button>
        </div>
      </header>
      <div className="model-routing-records-intro">
        <p>{copy('展示最近 30 条已保存的路由决策。记录中的模型与配置以决策当时为准。')}</p>
        <p className="model-routing-record-note">
          {copy('采用模型是路由结果，不代表调用已完成。费用为决策估算，不是实际账单。')}
        </p>
      </div>
      {query.isError ? (
        <LoadFailure title={copy('路由记录读取失败')} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <ContentState busy title={copy('正在读取路由记录')} />
      ) : query.data.records.length ? (
        <ol className="model-routing-record-list">
          {query.data.records.map((record, index) => (
            <li key={record.createdAt + index}>
              <RoutingRecord record={record} />
            </li>
          ))}
        </ol>
      ) : (
        <ContentState
          title={copy('暂无路由记录')}
          description={copy('插件启用后，符合路由条件的新任务会在这里留下决策记录。')}
        />
      )}
    </section>
  );
}
