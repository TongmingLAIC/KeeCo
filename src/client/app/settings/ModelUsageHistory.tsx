import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Button, ContentState, Select } from '@keeco/components/basic';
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

function UsageRow({ row }: { row: ModelUsageHistoryRow }) {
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
  const missing =
    row.promptTokens == null && row.completionTokens == null && row.totalTokens == null;
  const reason = row.failureReason && failureLabels[row.failureReason];
  return (
    <tr>
      <td className="model-usage-time">
        <time dateTime={row.createdAt}>
          <span>{time}</span> <small>{date}</small>
        </time>
      </td>
      <td className="model-usage-model">
        <strong>{row.modelLabel ?? interfaceCopy('未记录模型')}</strong>
        <small>{row.providerLabel ?? interfaceCopy('未记录供应商')}</small>
      </td>
      <td className="model-usage-result" data-status={row.status}>
        <span>{interfaceCopy(row.status ? statusLabels[row.status] : '未记录')}</span>
        {row.attemptIndex != null && row.attemptIndex > 1 && (
          <small>{interfaceCopy('第 {{n}} 次尝试', { n: row.attemptIndex })}</small>
        )}
        {reason && <small>{interfaceCopy(reason)}</small>}
        <small>
          {[row.httpStatus && row.httpStatus >= 400 ? `HTTP ${row.httpStatus}` : null, duration]
            .filter(Boolean)
            .join(' · ')}
        </small>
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
            {row.characters != null ? (
              <>
                {amount(row.characters)}
                <small>{interfaceCopy('字符')}</small>
              </>
            ) : (
              amount(row.promptTokens)
            )}
            {row.cacheReadTokens != null && (
              <small>{interfaceCopy('缓存读取 {{n}}', { n: amount(row.cacheReadTokens) })}</small>
            )}
            {row.cacheWriteTokens != null && (
              <small>{interfaceCopy('缓存写入 {{n}}', { n: amount(row.cacheWriteTokens) })}</small>
            )}
          </td>
          <td className="model-usage-amount model-usage-output">
            <span className="model-usage-mobile-label" aria-hidden>
              {interfaceCopy('输出 Token')}
            </span>
            {/* Speech is metered in characters; it has no output or total tokens. */}
            {row.characters != null ? '—' : amount(row.completionTokens)}
            {row.reasoningTokens != null && (
              <small>{interfaceCopy('推理 {{n}}', { n: amount(row.reasoningTokens) })}</small>
            )}
          </td>
          <td className="model-usage-amount model-usage-total">
            <span className="model-usage-mobile-label" aria-hidden>
              {interfaceCopy('合计 Token')}
            </span>
            {row.characters != null ? '—' : amount(row.totalTokens)}
          </td>
        </>
      )}
    </tr>
  );
}

export function ModelUsageHistory({ active }: { active: boolean }) {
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
  return (
    <section className="model-usage-history" aria-label={interfaceCopy('使用记录')}>
      <div className="model-usage-filters">
        <Select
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
        <Select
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
          title={interfaceCopy(
            filters.model !== undefined || filters.provider !== undefined
              ? '没有匹配的使用记录'
              : '暂无使用记录'
          )}
        />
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
          <Button disabled={!pages.length} onClick={() => setPages(pages.slice(0, -1))}>
            {interfaceCopy('上一页')}
          </Button>
          <Button disabled={!nextPage} onClick={() => nextPage && setPages([...pages, nextPage])}>
            {interfaceCopy('下一页')}
          </Button>
        </div>
      )}
    </section>
  );
}
