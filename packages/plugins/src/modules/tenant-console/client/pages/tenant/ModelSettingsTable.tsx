import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Button, Tag } from '@keeco/components/basic';
import { DataTable } from '@keeco/components/advanced';
import { PagePanel } from '@keeco/components/advanced/PageSkeletons';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import './TenantListToolbar.css';
import './ModelSettingsTable.css';

type Setting = {
  name: string;
  description: string;
  status: string;
  enabled?: boolean;
  action: string;
  control?: ReactNode;
  onClick: () => void;
};

export function ModelSettingsTable({
  title,
  rows,
  icon: Icon,
  extra
}: {
  title: string;
  rows: Setting[];
  icon: LucideIcon;
  extra?: ReactNode;
}) {
  const compact = useMobileForm();
  return (
    <PagePanel title={title} extra={extra} className="model-settings-table" flush>
      <DataTable<Setting>
        rowKey="name"
        dataSource={rows}
        pagination={false}
        zebra={false}
        columns={[
          {
            title: '设置项',
            key: 'name',
            width: compact ? undefined : '30.5%',
            render: (_, row) => (
              <div className="model-setting-name">
                <Button
                  type="text"
                  inline
                  hoverStyle="highlight"
                  className="model-setting-item"
                  icon={<Icon size={18} aria-hidden />}
                  onClick={row.onClick}
                >
                  <span className="model-setting-title">{row.name}</span>
                </Button>
                {compact && <small>{row.description}</small>}
              </div>
            )
          },
          { title: '说明', dataIndex: 'description', hidden: compact },
          {
            title: '状态',
            key: 'status',
            width: compact ? 86 : '22.5%',
            render: (_, { enabled, status }) => {
              const tone = enabled ? 'success' : 'default';
              return (
                <Tag color={tone} variant="filled" className="tenant-list-badge" data-tone={tone}>
                  {status}
                </Tag>
              );
            }
          },
          {
            title: <span>操作</span>,
            align: compact ? 'right' : 'left',
            key: 'controls',
            width: compact ? 92 : '23%',
            render: (_, row) =>
              row.control ?? (
                <Button type="link" inline aria-label={row.action + row.name} onClick={row.onClick}>
                  {row.action}
                </Button>
              )
          }
        ]}
      />
      <div className="model-settings-count">当前显示 {rows.length} 条记录</div>
    </PagePanel>
  );
}
