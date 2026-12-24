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
  sqlite: '数据库',
  container: '容器'
};

export function serviceTypeLabel(type: string): string {
  return TYPE_LABELS[type] ?? '其他服务类型';
}

export function serviceStatusLabel(status: ServiceCollectionStatus): string {
  return STATUS_LABELS[status] ?? '状态未知';
}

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

export function SampleTime({ at, generatedAt }: { at?: string | null; generatedAt: string }) {
  if (!at || !Number.isFinite(Date.parse(at))) return <>—</>;
  const seconds = Math.floor((Date.parse(generatedAt) - Date.parse(at)) / 1000);
  const absolute = formatFullDateTime(at);
  const relative =
    seconds < 0 || !Number.isFinite(seconds) || seconds >= 3600
      ? absolute
      : seconds < 5
        ? '刚刚'
        : seconds < 60
          ? `${seconds} 秒前`
          : `${Math.floor(seconds / 60)} 分钟前`;
  return (
    <time dateTime={at} title={absolute}>
      {relative}
    </time>
  );
}

export function ServiceListPanel({
  services,
  generatedAt,
  onSelect
}: {
  services: OpsService[];
  generatedAt: string;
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
          width: '32.3%',
          render: (_, service) => (
            <Button type="link" onClick={() => onSelect(service)}>
              {service.name}
            </Button>
          )
        },
        {
          title: '类型',
          width: '23.4%',
          render: (_, service) => serviceTypeLabel(service.type)
        },
        {
          title: '最近采集',
          width: '22%',
          render: (_, service) => <SampleTime at={service.lastSampleAt} generatedAt={generatedAt} />
        },
        {
          title: '采集状态',
          render: (_, service) => (
            <Tag variant="filled" color={STATUS_TAG_COLORS[service.status]}>
              {serviceStatusLabel(service.status)}
            </Tag>
          )
        }
      ]}
    />
  );
}
