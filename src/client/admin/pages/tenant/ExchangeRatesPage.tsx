import { useLocation, useSearchParams } from 'react-router-dom';
import { RotateCw } from 'lucide-react';
import { Button, ContentState, Grid, Skeleton, Tag } from '@keeco/components/basic';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { DataTable, ProPageContainer } from '@keeco/components/advanced';
import { PageHeader, PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { rebaseAdminHref, tenantRoute, useAdminRouteQuery } from '../../routing';
import { ManagementRouteButton } from '../ManagementRouteButton';
import {
  displayRate,
  useExchangeRateRecords,
  type ExchangeRateRecord
} from './exchangeRateRecords';
import './ExchangeRatesPage.css';

const columns = [
  { title: '日期', key: 'rateDate' },
  { title: '基准币种', key: 'baseCurrency' },
  { title: '目标币种', key: 'quoteCurrency' },
  { title: '汇率', key: 'rateDecimal' },
  { title: '来源', key: 'source' }
] as const;
const recordKey = (row: ExchangeRateRecord) =>
  [row.baseCurrency, row.quoteCurrency, row.rateDate].join(':');
const valueOf = (row: ExchangeRateRecord, key: (typeof columns)[number]['key']) =>
  key === 'rateDecimal' ? displayRate(row.rateDecimal) : row[key];

export default function ExchangeRatesPage() {
  const { tid } = useAdminRouteQuery();
  const { pathname } = useLocation();
  const [params, setParams] = useSearchParams();
  const requested = Number(params.get('page') || 1);
  const page =
    Number.isSafeInteger(requested) && requested > 0 && requested <= 2147483647 ? requested : 1;
  const query = useExchangeRateRecords(tid, page);
  const compact = Grid.useBreakpoint().md === false;
  const { data: rows, pagination } = query.data ?? {};
  const pages = pagination ? Math.max(1, Math.ceil(pagination.total / pagination.pageSize)) : 1;
  const changePage = (next: number) => {
    const updated = new URLSearchParams(params);
    if (next > 1) updated.set('page', String(next));
    else updated.delete('page');
    setParams(updated);
  };
  const refresh = () => void query.refetch();
  return (
    <ProPageContainer surface="admin">
      <div className="keeco-exchange-rates">
        <PageHeader
          title="汇率"
          description="查看本部署把外币计价折算为人民币时使用的汇率。"
          meta={
            <Tag bordered={false} color="default">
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
        <PagePanel
          title="汇率记录"
          description="汇率由部署方预置，控制台只能查看，不能新增或同步。1 单位基准币种 = 汇率 × 目标币种。"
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
          ) : compact ? (
            <ul className="keeco-exchange-records" aria-label="汇率记录">
              {rows.map((row) => (
                <li key={recordKey(row)}>
                  <dl>
                    {columns.map((col) => (
                      <div key={col.key}>
                        <dt>{col.title}</dt>
                        <dd>{valueOf(row, col.key)}</dd>
                      </div>
                    ))}
                  </dl>
                </li>
              ))}
            </ul>
          ) : (
            <DataTable<ExchangeRateRecord>
              className="keeco-exchange-table"
              rowKey={recordKey}
              dataSource={rows}
              pagination={false}
              tableLayout="fixed"
              columns={columns.map((col) => ({
                title: col.title,
                key: col.key,
                align: col.key === 'rateDecimal' ? ('right' as const) : undefined,
                render: (_, row) => valueOf(row, col.key)
              }))}
            />
          )}
          {pagination && rows && rows.length > 0 && (
            <nav className="keeco-exchange-pagination" aria-label="汇率记录分页">
              <span>共 {pagination.total} 条</span>
              <span className="keeco-exchange-pages">
                <Button
                  disabled={pagination.current <= 1}
                  onClick={() => changePage(pagination.current - 1)}
                >
                  上一页
                </Button>
                <span aria-current="page">
                  {pagination.current} / {pages}
                </span>
                <Button
                  disabled={pagination.current * pagination.pageSize >= pagination.total}
                  onClick={() => changePage(pagination.current + 1)}
                >
                  下一页
                </Button>
              </span>
            </nav>
          )}
        </PagePanel>
      </div>
    </ProPageContainer>
  );
}
