/** 服务清单面板：名称 + 类型 + 采集状态（来自后端真实采集，未知不代表服务停止）。 */
import { Button, Table, Tag } from '@keeco/components/basic';
import { formatFullDateTime } from '@keeco/shared/domain';
import type {
  OpsService,
  ServiceCollectionStatus
} from '@keeco/shared/hooks/platformServiceMonitor';

export const TYPE_LABELS: Record<string, string> = {
  node: '宿主节点',
  api: '应用进程',
  postgres: '数据库',
  container: '容器'
};

export const STATUS_LABELS: Record<ServiceCollectionStatus, string> = {
  ok: '采集正常',
  unknown: '状态未知',
  error: '采集异常'
};

export const STATUS_TAG_COLORS: Record<ServiceCollectionStatus, 'success' | 'default' | 'error'> = {
  ok: 'success',
  unknown: 'default',
  error: 'error'
};

export function ServiceListPanel({
  services,
  onSelect
}: {
  services: OpsService[];
  onSelect: (service: OpsService) => void;
}) {
  return (
    <Table
      rowKey="id"
      dataSource={services}
      pagination={false}
      scroll={{ x: 580 }}
      columns={[
        {
          title: '服务',
          width: '31%',
          render: (_, service) => (
            <Button type="link" onClick={() => onSelect(service)}>
              {service.name}
            </Button>
          )
        },
        {
          title: '类型',
          width: '24%',
          render: (_, service) => TYPE_LABELS[service.type] ?? service.type
        },
        {
          title: '最近采集',
          width: '22%',
          render: (_, service) =>
            service.lastSampleAt ? (
              <time
                dateTime={service.lastSampleAt}
                title={formatFullDateTime(service.lastSampleAt)}
              >
                {new Date(service.lastSampleAt).toLocaleTimeString()}
              </time>
            ) : (
              '—'
            )
        },
        {
          title: '采集状态',
          render: (_, service) => (
            <Tag variant="filled" color={STATUS_TAG_COLORS[service.status]}>
              {STATUS_LABELS[service.status]}
            </Tag>
          )
        }
      ]}
    />
  );
}
