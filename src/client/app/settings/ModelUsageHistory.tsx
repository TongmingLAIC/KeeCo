import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import chevron from '@keeco/shared/assets/mobile/chevronRight.svg';
import historyIcon from '@keeco/shared/assets/mobile/models/history.svg';
import { History } from 'lucide-react';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, ContentState, ListItemButton, Modal, Select } from '@keeco/components/basic';
import type {
  ModelCallStatus,
  ModelUsageFailureReason,
  ModelUsageHistoryPage,
  ModelUsageHistoryQuery,
  ModelUsageHistoryRow
} from '@keeco/contracts/model-usage';
import { usageApi } from '@keeco/shared/api';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { formatDateTime } from '@keeco/shared/dateTime';

const statusLabels: Record<ModelCallStatus, string> = {
  succeeded: '成功',
  failed: '失败',
  refused: '已拒绝',
  cancelled: '已取消',
  truncated: '输出已截断'
};
const failureLabels: Record<ModelUsageFailureReason, string> = {
  provider_output_limit_exceeded: '请求的输出上限过高',
  provider_context_exceeded: '超过上下文长度限制',
  provider_authentication_failed: '密钥验证失败',
  provider_permission_denied: '模型访问被拒绝',
  provider_subscription_invalid: '订阅或额度不可用',
  provider_timeout: '模型服务响应超时',
  provider_unreachable: '无法连接模型服务'
};

function UsageRow({ row, mobile = false }: { row: ModelUsageHistoryRow; mobile?: boolean }) {
  const [open, setOpen] = useState(false);
  const locale = interfaceLocale();
  const [date, time] = formatDateTime(row.createdAt).split(' ');
  const amount = (n: number | null) => n?.toLocaleString(locale) ?? interfaceCopy('未返回');
  const duration =
    row.latencyMs == null
      ? null
      : row.latencyMs < 1000
        ? interfaceCopy('{{n}} 毫秒', { n: amount(row.latencyMs) })
        : interfaceCopy('{{n}} 秒', {
            n: (row.latencyMs / 1000).toLocaleString(locale, { maximumFractionDigits: 1 })
          });
  const characters = row.characters == null ? null : amount(row.characters);
  const missing =
    characters == null &&
    row.promptTokens == null &&
    row.completionTokens == null &&
    row.totalTokens == null;
  // A speech model may report both a character count and a token count. When it
  // does, the tokens are what was actually metered, so they are shown and the
  // character count is noted beside them; a character count alone, or one
  // beside tokens the upstream pinned to zero, is shown as characters as before.
  const hasTokens =
    (row.promptTokens ?? 0) !== 0 ||
    (row.completionTokens ?? 0) !== 0 ||
    (row.totalTokens ?? 0) !== 0;
  const byCharacters = characters != null && !hasTokens;
  const charactersNote = characters != null && hasTokens ? characters : null;
  const reason = row.failureReason && failureLabels[row.failureReason];
  const model = row.modelLabel ?? interfaceCopy('未记录模型');
  const provider = row.providerLabel ?? interfaceCopy('未记录供应商');
  const result = interfaceCopy(row.status ? statusLabels[row.status] : '未记录');
  const attempt =
    row.attemptIndex != null && row.attemptIndex > 1
      ? interfaceCopy('第 {{n}} 次尝试', { n: row.attemptIndex })
      : null;
  const response = [
    row.httpStatus && row.httpStatus >= 400 ? `HTTP ${row.httpStatus}` : null,
    duration
  ]
    .filter(Boolean)
    .join(' · ');
  const read =
    row.cacheReadTokens != null
      ? interfaceCopy('缓存读取 {{n}}', { n: amount(row.cacheReadTokens) })
      : null;
  const write =
    row.cacheWriteTokens != null
      ? interfaceCopy('缓存写入 {{n}}', { n: amount(row.cacheWriteTokens) })
      : null;
  const reasoning =
    row.reasoningTokens != null
      ? interfaceCopy('推理 {{n}}', { n: amount(row.reasoningTokens) })
      : null;
  const detail = open && (
    <Modal
      open
      className={mobile ? 'mobile-model-usage-detail' : undefined}
      title={interfaceCopy('调用明细')}
      onCancel={() => setOpen(false)}
      footer={
        <Button
          type="primary"
          block={mobile}
          mobileAction={mobile ? 'primary' : undefined}
          onClick={() => setOpen(false)}
        >
          {interfaceCopy('返回记录')}
        </Button>
      }
    >
      <div className="model-usage-detail">
        <header>
          <History size={20} aria-hidden />
          <strong>{model}</strong>
          <span data-status={row.status}>{result}</span>
        </header>
        <dl>
          <dt>{interfaceCopy('调用时间')}</dt>
          <dd>{formatDateTime(row.createdAt)}</dd>
          <dt>{interfaceCopy('供应商')}</dt>
          <dd>{provider}</dd>
          {(reason || attempt || response) && (
            <>
              <dt>{interfaceCopy('调用结果')}</dt>
              <dd>
                {[reason && interfaceCopy(reason), attempt, response].filter(Boolean).join(' · ')}
              </dd>
            </>
          )}
          {byCharacters ? (
            <>
              <dt>{interfaceCopy('字符')}</dt>
              <dd>{characters}</dd>
            </>
          ) : missing ? (
            <>
              <dt>{interfaceCopy('合计 Token')}</dt>
              <dd>{interfaceCopy('未返回 Token 用量')}</dd>
            </>
          ) : (
            <>
              <dt>{interfaceCopy('输入 Token')}</dt>
              <dd>{[amount(row.promptTokens), read, write].filter(Boolean).join(' · ')}</dd>
              <dt>{interfaceCopy('输出 Token')}</dt>
              <dd>{[amount(row.completionTokens), reasoning].filter(Boolean).join(' · ')}</dd>
              <dt>{interfaceCopy('合计 Token')}</dt>
              <dd>{amount(row.totalTokens)}</dd>
              {charactersNote && (
                <>
                  <dt>{interfaceCopy('字符')}</dt>
                  <dd>{charactersNote}</dd>
                </>
              )}
            </>
          )}
        </dl>
      </div>
    </Modal>
  );
  if (mobile)
    return (
      <li>
        <ListItemButton variant="detail" aria-haspopup="dialog" onClick={() => setOpen(true)}>
          <img alt="" src={historyIcon} />
          <span className="mobile-model-copy">
            <strong>{model}</strong>
            <small>{provider}</small>
            <small>
              <time dateTime={row.createdAt}>
                {date} · {time}
              </time>
            </small>
          </span>
          <span className="model-usage-result" data-status={row.status}>
            <span>{result}</span>
            <small>
              {byCharacters
                ? characters + ' ' + interfaceCopy('字符')
                : row.totalTokens == null
                  ? interfaceCopy('未返回 Token 用量')
                  : amount(row.totalTokens) +
                    ' tokens' +
                    (charactersNote ? ` · ${charactersNote} ${interfaceCopy('字符')}` : '')}
            </small>
          </span>
          <img alt="" src={chevron} />
        </ListItemButton>
        {detail}
      </li>
    );
  return (
    <tr>
      <td className="model-usage-time">
        <Button
          type="text"
          icon={<History size={16} aria-hidden />}
          inline
          className="model-usage-open"
          aria-haspopup="dialog"
          aria-label={`${interfaceCopy('调用明细')} · ${model} · ${time}`}
          onClick={() => setOpen(true)}
        >
          <time dateTime={row.createdAt}>
            <span>{time}</span> <small>{date}</small>
          </time>
        </Button>
        {detail}
      </td>
      <td className="model-usage-model">
        <strong>{model}</strong>
        <small>{provider}</small>
      </td>
      <td className="model-usage-result" data-status={row.status}>
        <span>{result}</span>
        {attempt && <small>{attempt}</small>}
        {reason && <small>{interfaceCopy(reason)}</small>}
        {response && <small>{response}</small>}
      </td>
      {missing ? (
        <td colSpan={3} className="model-usage-missing">
          {interfaceCopy('未返回 Token 用量')}
        </td>
      ) : (
        <>
          <td className="model-usage-amount model-usage-input">
            <span className="model-usage-mobile-label" aria-hidden>
              {interfaceCopy('输入 Token')}
            </span>
            {byCharacters ? (
              <>
                {characters}
                <small>{interfaceCopy('字符')}</small>
              </>
            ) : (
              amount(row.promptTokens)
            )}
            {charactersNote && <small>{interfaceCopy('{{n}} 字符', { n: charactersNote })}</small>}
            {read && <small>{read}</small>}
            {write && <small>{write}</small>}
          </td>
          <td className="model-usage-amount model-usage-output">
            <span className="model-usage-mobile-label" aria-hidden>
              {interfaceCopy('输出 Token')}
            </span>
            {byCharacters ? '—' : amount(row.completionTokens)}
            {reasoning && <small>{reasoning}</small>}
          </td>
          <td className="model-usage-amount model-usage-total">
            <span className="model-usage-mobile-label" aria-hidden>
              {interfaceCopy('合计 Token')}
            </span>
            {byCharacters ? '—' : amount(row.totalTokens)}
          </td>
        </>
      )}
    </tr>
  );
}

export function ModelUsageHistory({
  active,
  mobile = false
}: {
  active: boolean;
  mobile?: boolean;
}) {
  useInterfaceLanguage();
  const { user } = useAuth();
  const tenant = useActiveTenantScope();
  const [filters, setFilters] = useState<Pick<ModelUsageHistoryQuery, 'provider' | 'model'>>({});
  const [pages, setPages] = useState<NonNullable<ModelUsageHistoryPage['next']>[]>([]);
  const params = { ...filters, ...pages.at(-1) };
  const history = useQuery({
    queryKey: [
      'usage',
      'self-history',
      user?.kind,
      authSubjectId(user),
      user?.tenantId,
      tenant,
      params
    ],
    queryFn: ({ signal }) => usageApi.selfHistory(params, signal),
    enabled: active && Boolean(user)
  });

  function changeFilters(next: typeof filters) {
    setFilters(next);
    setPages([]);
  }
  const data = history.data;
  const fallbackProvider = interfaceCopy('未记录供应商');
  const fallbackModel = interfaceCopy('未记录模型');
  const nextPage = data?.next;
  const filtered = filters.model !== undefined || filters.provider !== undefined;
  return (
    <section className="model-usage-history" aria-label={interfaceCopy('使用记录')}>
      <div className="model-usage-filters">
        <span>{interfaceCopy('供应商')}</span>
        <Select
          classNames={{ root: 'model-usage-filter', placeholder: 'model-usage-placeholder' }}
          aria-label={interfaceCopy('供应商')}
          placeholder={interfaceCopy('全部供应商')}
          value={filters.provider}
          allowClear
          showSearch={{ optionFilterProp: 'label' }}
          options={data?.providers.map(({ value, label }) => ({
            value,
            label: label ?? fallbackProvider
          }))}
          onChange={(provider: string | undefined) => changeFilters({ provider })}
        />
        <span>{interfaceCopy('模型')}</span>
        <Select
          classNames={{ root: 'model-usage-filter', placeholder: 'model-usage-placeholder' }}
          aria-label={interfaceCopy('模型')}
          placeholder={interfaceCopy('全部模型')}
          value={filters.model}
          allowClear
          showSearch={{ optionFilterProp: 'label' }}
          options={data?.models.map(({ value, label }) => ({
            value,
            label: label ?? fallbackModel
          }))}
          onChange={(model: string | undefined) => changeFilters({ ...filters, model })}
        />
      </div>
      {history.isError ? (
        <LoadFailure title={interfaceCopy('使用记录读取失败')} onRetry={history.refetch} />
      ) : !data ? (
        <ContentState busy title={interfaceCopy('正在读取用量')} />
      ) : data.rows.length === 0 ? (
        <ContentState
          title={interfaceCopy(filtered ? '没有匹配的使用记录' : '暂无使用记录')}
          actions={
            filtered && (
              <Button onClick={() => changeFilters({})}>{interfaceCopy('清除筛选')}</Button>
            )
          }
        />
      ) : mobile ? (
        <section>
          <h2>{interfaceCopy('调用明细')}</h2>
          <ul className="mobile-model-usage-list">
            {data.rows.map((row) => (
              <UsageRow key={row.id} row={row} mobile />
            ))}
          </ul>
        </section>
      ) : (
        <div
          className="model-usage-scroll"
          role="region"
          aria-label={interfaceCopy('调用明细')}
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                <th scope="col">{interfaceCopy('调用时间')}</th>
                <th scope="col">{interfaceCopy('模型与供应商')}</th>
                <th scope="col">{interfaceCopy('调用结果')}</th>
                <th scope="col" className="model-usage-amount">
                  {interfaceCopy('输入 Token')}
                </th>
                <th scope="col" className="model-usage-amount">
                  {interfaceCopy('输出 Token')}
                </th>
                <th scope="col" className="model-usage-amount">
                  {interfaceCopy('合计 Token')}
                </th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((row) => (
                <UsageRow key={row.id} row={row} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(pages.length > 0 || nextPage) && (
        <div className="model-usage-paging">
          <span role="status">{interfaceCopy('第 {{page}} 页', { page: pages.length + 1 })}</span>
          <Button disabled={!pages.length} onClick={() => setPages(pages.slice(0, -1))}>
            {interfaceCopy('上一页')}
          </Button>
          <Button
            type="primary"
            disabled={!nextPage}
            onClick={() => nextPage && setPages([...pages, nextPage])}
          >
            {interfaceCopy('下一页')}
          </Button>
        </div>
      )}
    </section>
  );
}
