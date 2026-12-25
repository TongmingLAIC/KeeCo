import { useLocation, useSearchParams } from 'react-router-dom';
import { FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { Repeat, RotateCw } from 'lucide-react';
import { Button, ContentState, Skeleton, Tag } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { DataTable, ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '@keeco/shared/menu/consoleRoutes';
import { ManagementRouteButton } from '@keeco/plugins/libraries/console/client/pages/ManagementRouteButton';
import {
  displayRate,
  useExchangeRateRecords,
  type ExchangeRateRecord
} from './exchangeRateRecords';
import './ExchangeRatesPage.css';

const currencyNames = new Intl.DisplayNames('zh-CN', { type: 'currency', fallback: 'none' });

function currencyLabel(code: string) {
  const name = /^[a-z]{3}$/i.test(code) && currencyNames.of(code);
  return name ? (
    <>
      {name}
      <small>{code}</small>
    </>
  ) : (
    code
  );
}

function recordDate(value: string) {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return parts ? (
    <time dateTime={value}>
      <strong>
        {Number(parts[2])} 月 {Number(parts[3])} 日
      </strong>
      <small>{parts[1]} 年</small>
    </time>
  ) : (
    value
  );
}

const recordKey = (row: ExchangeRateRecord) =>
  [row.baseCurrency, row.quoteCurrency, row.rateDate].join(':');

export default function ExchangeRatesPage() {
  const { tid } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const [params, setParams] = useSearchParams();
  const requested = Number(params.get('page') || 1);
  const page =
    Number.isSafeInteger(requested) && requested > 0 && requested <= 2147483647 ? requested : 1;
  const query = useExchangeRateRecords(tid, page);
  const compact = useMobileForm();
  const { data: rows, pagination } = query.data ?? {};
  const pages = pagination ? Math.max(1, Math.ceil(pagination.total / pagination.pageSize)) : 1;
  const history = page > 1;
  const pairs = [...new Set(rows?.map((row) => row.baseCurrency + ' → ' + row.quoteCurrency))];
  const sources = [...new Set(rows?.map((row) => row.source).filter(Boolean))];
  const changePage = (next: number) => {
    const updated = new URLSearchParams(params);
    if (next > 1) updated.set('page', String(next));
    else updated.delete('page');
    setParams(updated, { replace: history });
  };
  const refresh = () => void query.refetch();
  return (
    <ProPageContainer surface="admin">
      <div className="keeco-exchange-rates">
        <PageHeader
          title={history ? '汇率历史' : '汇率'}
          description="查看本部署把外币计价折算为人民币时使用的汇率。"
          meta={
            <Tag variant="filled" color="default">
              只读
            </Tag>
          }
          actions={
            <Button
              icon={<RotateCw size={14} aria-hidden />}
              onClick={refresh}
              loading={query.isFetching}
              disabled={!tid}
            >
              刷新
            </Button>
          }
        />
        {query.error && rows && (
          <StatusNotice as="div" tone="error" role="alert" className="keeco-exchange-feedback">
            <span>刷新失败，当前显示上次读取的记录。{query.error.message}</span>
            <Button type="link" onClick={refresh} loading={query.isFetching}>
              重试
            </Button>
          </StatusNotice>
        )}
        <div className={history ? 'enterprise-detail-grid' : 'enterprise-exchange-overview'}>
          <PagePanel
            title={history ? '汇率历史' : '汇率记录'}
            description={
              history
                ? `第 ${pagination?.current ?? page} 页 · 按日期倒序`
                : '汇率由部署方预置。1 单位基准币种 = 汇率 × 目标币种。'
            }
            flush
            aria-busy={query.isFetching}
          >
            {!tid ? (
              <ContentState
                tone="warning"
                title="未选择企业"
                description="在顶部切换到一个企业后查看其汇率记录。"
              />
            ) : query.error && !rows ? (
              <ContentState
                tone="error"
                title="汇率加载失败"
                description={query.error.message}
                actions={
                  <Button onClick={refresh} loading={query.isFetching}>
                    重试
                  </Button>
                }
              />
            ) : !rows ? (
              <div role="status" aria-label="正在读取汇率" className="keeco-exchange-loading">
                <Skeleton active title={false} paragraph={{ rows: 4 }} />
              </div>
            ) : !rows.length ? (
              page > 1 ? (
                <ContentState
                  title="这一页没有汇率记录"
                  description="记录可能已经变化，回到第一页查看。"
                  actions={<Button onClick={() => changePage(1)}>回到第一页</Button>}
                />
              ) : (
                <ContentState
                  title="尚无汇率"
                  description="汇率由部署方预置。缺少汇率时，非人民币计价的调用无法折算为人民币计入企业预算，用量分析会按原币种单独列示并标记缺少汇率。"
                  actions={
                    <ManagementRouteButton
                      variant="outlined"
                      to={rebaseAdminHref(tenantRoute(tid, 'usage'), pathname)}
                    >
                      查看用量分析
                    </ManagementRouteButton>
                  }
                />
              )
            ) : (
              <DataTable<ExchangeRateRecord>
                className="keeco-exchange-table"
                rowKey={recordKey}
                dataSource={rows}
                pagination={false}
                zebra={false}
                tableLayout="fixed"
                columns={[
                  {
                    title: '日期',
                    key: 'date',
                    render: (_, row) => (
                      <div className="keeco-exchange-date">
                        <Repeat size={18} aria-hidden />
                        {recordDate(row.rateDate)}
                      </div>
                    )
                  },
                  {
                    title: compact ? '货币对' : '基准币种',
                    key: 'baseCurrency',
                    width: compact ? '31%' : '18.78%',
                    render: (_, row) =>
                      compact ? (
                        <span>
                          {row.baseCurrency} → {row.quoteCurrency}
                        </span>
                      ) : (
                        currencyLabel(row.baseCurrency)
                      )
                  },
                  {
                    title: '目标币种',
                    key: 'quoteCurrency',
                    width: '18.26%',
                    hidden: compact,
                    render: (_, row) => currencyLabel(row.quoteCurrency)
                  },
                  {
                    title: '汇率',
                    key: 'rate',
                    width: compact ? '34%' : '16.87%',
                    render: (_, row) => (
                      <>
                        <span>{displayRate(row.rateDecimal)}</span>
                        {compact && <small>来源 {row.source}</small>}
                      </>
                    )
                  },
                  {
                    title: '维护方式',
                    key: 'source',
                    width: '17.74%',
                    hidden: compact || history,
                    render: (_, row) => (
                      <>
                        只读<small>来源 {row.source}</small>
                      </>
                    )
                  }
                ]}
              />
            )}
            {pagination && rows && rows.length > 0 && (
              <nav className="keeco-exchange-pagination" aria-label="汇率记录分页">
                <span>
                  当前显示 {rows.length} 条记录 · <span>共 {pagination.total} 条</span>
                </span>
                <span className="keeco-exchange-pages">
                  {history && <Button onClick={() => changePage(1)}>返回</Button>}
                  <Button
                    type="link"
                    disabled={pagination.current <= 1}
                    onClick={() => changePage(pagination.current - 1)}
                  >
                    上一页
                  </Button>
                  <span aria-current="page">
                    {pagination.current} / {pages}
                  </span>
                  <Button
                    type="link"
                    disabled={pagination.current * pagination.pageSize >= pagination.total}
                    onClick={() => changePage(pagination.current + 1)}
                  >
                    下一页
                  </Button>
                </span>
              </nav>
            )}
          </PagePanel>
          {history && (
            <PagePanel title="相关信息" className="enterprise-detail-facts">
              <FieldGrid
                columns={1}
                items={[
                  { label: '折算方向', value: pairs.join('、') },
                  {
                    label: '维护方式',
                    value: sources.length ? '预置汇率 · ' + sources.join('、') : '预置汇率'
                  }
                ]}
              />
            </PagePanel>
          )}
        </div>
      </div>
    </ProPageContainer>
  );
}
