import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, Drawer } from '@keeco/components/basic';
import { DetailSection, DetailSummary, FieldGrid } from '@keeco/components/advanced/DetailLayout';
import { ScrollText } from 'lucide-react';
import type { AuditEntry } from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';
import {
  auditDetailText,
  auditRecordTitle,
  auditResourceTypeLabel,
  buildAuditActivitySummary
} from './auditDisplay';

function idField(key: string, label: string, value: string | undefined, fallback = '未记录') {
  const exact = value?.trim();
  return { key, label, value: exact || fallback, copy: Boolean(exact), wide: true };
}

export function AuditDetailDrawer({
  entry,
  missing,
  timezone,
  onClose,
  onAction,
  onTenant,
  onObject
}: {
  entry?: AuditEntry;
  missing: boolean;
  timezone: string;
  onClose: () => void;
  onAction: (action: string) => void;
  onTenant: (tenantId: string) => void;
  onObject: (type: string, id: string) => void;
}) {
  const summary = entry && buildAuditActivitySummary(entry);
  const title = entry ? auditRecordTitle(entry.action) : '';
  const content = entry && (entry.detail || Object.keys(entry.payload ?? {}).length > 0);
  const objectType = entry?.resourceType?.trim();
  const objectLabel = objectType
    ? auditResourceTypeLabel(objectType) === '关联对象'
      ? objectType
      : auditResourceTypeLabel(objectType)
    : '';
  return (
    <Drawer
      open={Boolean(entry) || missing}
      onClose={onClose}
      title="审计记录详情"
      overlaySize="standard"
      destroyOnHidden
      footer={
        entry ? (
          <div className="identity-audit-detail-footer">
            <Button variant="outlined" onClick={() => onAction(entry.action)}>
              筛选此动作
            </Button>
            {entry.tenantId && (
              <Button variant="outlined" onClick={() => onTenant(entry.tenantId!)}>
                筛选此企业
              </Button>
            )}
            <Button
              variant="outlined"
              disabled={!entry.resourceId || !entry.resourceType}
              onClick={() => {
                if (entry.resourceType && entry.resourceId)
                  onObject(entry.resourceType, entry.resourceId);
              }}
            >
              按此对象筛选
            </Button>
          </div>
        ) : undefined
      }
    >
      {entry && summary ? (
        <>
          <DetailSummary
            icon={<ScrollText size={18} />}
            title={title}
            subtitle={`${summary.domain} · ${formatFullDateTime(entry.createdAt)} · ${timezone}`}
          />
          <DetailSection title="操作">
            <FieldGrid
              items={[
                { key: 'actor', label: '操作主体', value: entry.actorEmail || '未记录邮箱' },
                {
                  key: 'tenant',
                  label: '企业',
                  value: entry.tenantName || (entry.tenantId ? '名称未记录' : '未关联企业')
                },
                { key: 'object', label: '对象类型', value: objectLabel || '未记录' },
                {
                  key: 'action',
                  label: '动作代码',
                  value: entry.action,
                  copy: title !== entry.action
                }
              ]}
            />
          </DetailSection>
          {content && (
            <DetailSection title="记录内容">
              <pre className="identity-audit-payload">{auditDetailText(entry)}</pre>
            </DetailSection>
          )}
          <DetailSection title="标识">
            <FieldGrid
              items={[
                idField('id', '记录 ID', entry.id),
                idField('tenantId', '企业 ID', entry.tenantId, '未关联企业'),
                idField('actorId', '操作主体 ID', entry.actorId),
                idField('resourceId', '对象 ID', entry.resourceId)
              ]}
            />
          </DetailSection>
        </>
      ) : (
        <StatusNotice as="div" tone="warning" className="identity-audit-missing" role="alert">
          <p>记录不存在或不可见，无法读取这条记录。</p>
          <Button variant="outlined" onClick={onClose}>
            返回列表
          </Button>
        </StatusNotice>
      )}
    </Drawer>
  );
}
