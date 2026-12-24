import { useLayoutEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { DataTable, type DataTableProps } from '@keeco/components/advanced/DataTable';
import './EnterpriseUsageTable.css';

interface UsageRow {
  id: string | null;
  name: string;
  count: string;
  tokens: string;
  tokenDetail?: string;
  cost: string;
  href?: string;
}

export function EnterpriseUsageTable({
  rows,
  object,
  action,
  empty,
  countLabel
}: {
  rows: UsageRow[];
  object: '模型' | '智能体';
  action: '查看请求' | '查看用量';
  empty?: string;
  countLabel: '调用次数' | '请求数';
}) {
  const host = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const element = host.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width) setCompact(entry.contentRect.width < 680);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const columns: DataTableProps<UsageRow>['columns'] = [
    {
      title: object,
      width: compact ? undefined : '28.35%',
      render: (_, row) => (
        <div className="enterprise-usage-object">
          <strong>{row.name}</strong>
          {compact && (
            <>
              <small>
                {countLabel} {row.count} · Token {row.tokens}
              </small>
              {row.tokenDetail && <small>{row.tokenDetail}</small>}
              <small>费用 {row.cost}</small>
            </>
          )}
        </div>
      )
    }
  ];
  if (!compact) {
    columns.push(
      { title: countLabel, dataIndex: 'count', width: '18.78%' },
      {
        title: 'Token 用量',
        width: '18.26%',
        render: (_, row) => (
          <div className="enterprise-usage-tokens">
            {row.tokens}
            {row.tokenDetail && <small>{row.tokenDetail}</small>}
          </div>
        )
      },
      { title: '费用', dataIndex: 'cost' }
    );
  }
  if (rows.some((row) => row.href)) {
    columns.push({
      title: <span>操作</span>,
      align: compact ? 'right' : 'left',
      width: compact ? 100 : '17.74%',
      render: (_, row) =>
        row.href ? (
          <Link
            className="enterprise-usage-action"
            aria-label={`${action} · ${row.name}`}
            to={row.href}
          >
            {action}
          </Link>
        ) : (
          '—'
        )
    });
  }

  return (
    <div className="enterprise-usage-table" ref={host}>
      <DataTable<UsageRow>
        sticky={false}
        zebra={false}
        rowKey={(row) => row.id ?? 'unattributed-row'}
        dataSource={rows}
        pagination={{ pageSize: 20, hideOnSinglePage: true }}
        locale={empty ? { emptyText: empty } : undefined}
        columns={columns}
      />
    </div>
  );
}
