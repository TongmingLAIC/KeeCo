import { LoadFailure } from '@keeco/components/basic/LoadFailure';
import { ContentState, Select } from '@keeco/components/basic';
import { useSelfUsage } from '@keeco/shared/hooks';
import type { UsageBreakdown } from '@keeco/shared/api';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { useState } from 'react';

const windows = [7, 30, 90] as const;

const windowLabels: Record<(typeof windows)[number], string> = {
  7: '近 7 天',
  30: '近 30 天',
  90: '近 90 天'
};

function modelLabel(row: UsageBreakdown) {
  return row.label?.trim() || interfaceCopy('未知模型');
}

/** Aggregate call statistics behind the per-call history, with a selectable time window. */
export function ModelUsageSummary() {
  useInterfaceLanguage();
  const [days, setDays] = useState<(typeof windows)[number]>(30);
  const usage = useSelfUsage(
    { days, sections: 'totals,by_model' },
    { staleTime: 60_000 }
  );
  const locale = interfaceLocale();
  const amount = (value: number) => value.toLocaleString(locale);
  const models = [...(usage.data?.byModel ?? [])].sort(
    (a, b) => b.requestCount - a.requestCount || b.totalTokens - a.totalTokens
  );
  const totals = usage.data?.totals;
  const empty = !!totals && totals.requestCount === 0 && models.length === 0;
  return (
    <section className="model-usage-summary" aria-label={interfaceCopy('用量')}>
      <div className="model-usage-summary-head">
        <h2>{interfaceCopy('用量')}</h2>
        <Select
          aria-label={interfaceCopy('统计时间窗')}
          classNames={{ root: 'model-usage-filter' }}
          value={String(days)}
          options={windows.map((value) => ({
            value: String(value),
            label: interfaceCopy(windowLabels[value])
          }))}
          onChange={(value: string) => setDays(Number(value) as (typeof windows)[number])}
        />
      </div>
      {usage.isError ? (
        <LoadFailure title={interfaceCopy('用量统计读取失败')} onRetry={usage.refetch} />
      ) : !usage.data ? (
        <ContentState busy title={interfaceCopy('正在读取用量统计')} />
      ) : empty ? (
        <ContentState
          title={interfaceCopy('还没有模型调用')}
          description={interfaceCopy(
            '发起会话或任务后，模型用量会从这里开始累计。统计保留在近 90 天内。'
          )}
        />
      ) : (
        <div
          className="model-usage-scroll"
          role="region"
          aria-label={interfaceCopy('模型用量统计')}
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                <th scope="col">{interfaceCopy('模型')}</th>
                <th scope="col" className="model-usage-amount">
                  {interfaceCopy('请求数')}
                </th>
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
              {models.map((row) => (
                <tr key={row.id || row.label}>
                  <td className="model-usage-model">{modelLabel(row)}</td>
                  <td className="model-usage-amount">{amount(row.requestCount)}</td>
                  <td className="model-usage-amount">{amount(row.promptTokens)}</td>
                  <td className="model-usage-amount">{amount(row.completionTokens)}</td>
                  <td className="model-usage-amount">{amount(row.totalTokens)}</td>
                </tr>
              ))}
              {totals && (
                <tr className="model-usage-summary-total">
                  <td className="model-usage-model">{interfaceCopy('合计')}</td>
                  <td className="model-usage-amount">{amount(totals.requestCount)}</td>
                  <td className="model-usage-amount">{amount(totals.promptTokens)}</td>
                  <td className="model-usage-amount">{amount(totals.completionTokens)}</td>
                  <td className="model-usage-amount">{amount(totals.totalTokens)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
