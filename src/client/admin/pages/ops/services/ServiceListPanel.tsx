/** 服务清单面板：名称 + 类型 + 采集状态（来自后端真实采集，未知不代表服务停止）。 */
import { Tooltip } from '@keeco/components/basic';
import { ActionSurface } from '@keeco/components/basic';
import type {
  OpsService,
  ServiceCollectionStatus
} from '@keeco/shared/hooks/platformServiceMonitor';

export const TYPE_LABELS: Record<string, string> = {
  node: '宿主节点',
  api: '应用进程',
  postgres: 'PostgreSQL',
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
  selectedId,
  onSelect
}: {
  services: OpsService[];
  selectedId: string | null;
  onSelect: (service: OpsService) => void;
}) {
  return (
    <div className="ops-services-list">
      <div className="ops-services-list-body" aria-label="服务清单">
        {services.map((service) => {
          const selected = service.id === selectedId;
          return (
            <ActionSurface
              key={service.id}
              className="ops-services-list-item"
              selected={selected}
              aria-label={`${service.name} ${TYPE_LABELS[service.type] ?? service.type} ${STATUS_LABELS[service.status]}`}
              onActivate={() => onSelect(service)}
            >
              <span
                className="ops-services-list-item-dot"
                data-status={service.status}
                aria-hidden
              />
              <div className="ops-services-list-item-body">
                <Tooltip title={service.name}>
                  <span className="ops-services-list-item-id">{service.name}</span>
                </Tooltip>
                <div className="ops-services-list-item-meta">
                  {TYPE_LABELS[service.type] ?? service.type} · {STATUS_LABELS[service.status]}
                </div>
              </div>
            </ActionSurface>
          );
        })}
      </div>
    </div>
  );
}
