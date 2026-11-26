import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { AccountQuota } from '@keeco/shared/api';
import { Progress } from '@keeco/components/basic';
import { formatBillingPeriodRange } from '@keeco/components/advanced';
import { formatCost, formatTokens } from '@keeco/shared/domain';

export default function AccountQuotaSummary({
  data,
  hasError
}: {
  data?: AccountQuota[];
  hasError: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (hasError)
    return (
      <StatusNotice as="p" tone="error" role="status">
        {interfaceCopy('额度读取失败，请稍后重试')}
      </StatusNotice>
    );
  if (!data)
    return (
      <StatusNotice as="p" tone="loading" role="status">
        {interfaceCopy('正在读取额度')}
      </StatusNotice>
    );
  if (!data.length)
    return (
      <StatusNotice as="p" tone="neutral">
        {interfaceCopy('暂无企业提供的额度；个人自配供应商不扣平台额度')}
      </StatusNotice>
    );
  return (
    <div className="profile-quota-sources" aria-label={interfaceCopy('各费用来源额度')}>
      {data.map((entry) => (
        <section
          key={entry.tenantId}
          aria-label={interfaceCopy('{{v0}}额度', { v0: entry.tenantName })}
        >
          <strong>
            {entry.tenantName} ·{' '}
            {entry.kind === 'personal'
              ? interfaceCopy('个人额度')
              : interfaceCopy('企业提供的额度')}
          </strong>
          {entry.status !== 'available' ? (
            <StatusNotice
              as="p"
              tone={
                entry.status === 'authentication_required'
                  ? 'info'
                  : entry.status === 'not_configured'
                    ? 'info'
                    : 'warning'
              }
              role="status"
            >
              {entry.status === 'authentication_required'
                ? interfaceCopy('需完成企业认证后查看额度')
                : entry.status === 'not_configured'
                  ? interfaceCopy('未设置企业额度')
                  : interfaceCopy('额度暂时无法读取')}
            </StatusNotice>
          ) : (
            <>
              {entry.quota.billingPeriod && (
                <p>
                  {interfaceCopy('账期 ')}
                  {formatBillingPeriodRange(entry.quota.billingPeriod)}
                </p>
              )}
              <div className="profile-quota-measures">
                <div>
                  <QuotaAmount
                    label={interfaceCopy('费用')}
                    used={entry.quota.usedCostCents}
                    limit={entry.quota.costLimitCents}
                    format={formatCost}
                  />
                  <div className="profile-quota-balances">
                    <div>
                      <span>{interfaceCopy('预占')}</span>
                      <strong
                        title={
                          entry.quota.reservedCost
                            ? `精确预占：￥${entry.quota.reservedCost}；展示金额按分分摊尾差`
                            : undefined
                        }
                      >
                        {entry.quota.reservedCostCents === undefined
                          ? '—'
                          : formatCost(entry.quota.reservedCostCents)}
                      </strong>
                    </div>
                    <div>
                      <span>{interfaceCopy('可用额度')}</span>
                      <strong>
                        {entry.quota.availableCostCents === undefined
                          ? '—'
                          : entry.quota.availableCostCents === null
                            ? '未设上限'
                            : formatCost(entry.quota.availableCostCents)}
                      </strong>
                    </div>
                  </div>
                </div>
                <QuotaAmount
                  label={interfaceCopy('计入额度的 Token')}
                  used={entry.quota.usedTokens}
                  limit={entry.quota.tokenLimit}
                  format={formatTokens}
                />
              </div>
            </>
          )}
        </section>
      ))}
    </div>
  );
}

function QuotaAmount({
  label,
  used,
  limit,
  format
}: {
  label: string;
  used: number;
  limit: number;
  format: (value: number) => string;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <div className="profile-quota-line">
      <div>
        <span>
          {label}
          {interfaceCopy(' · 已用 / 额度')}
        </span>
      </div>
      <strong>
        {format(used)} / {limit > 0 ? format(limit) : interfaceCopy('未设上限')}
      </strong>
      {limit > 0 && (
        <Progress
          percent={Math.min(100, Math.round((used / limit) * 100))}
          showInfo={false}
          size="small"
        />
      )}
    </div>
  );
}
