import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Button, Drawer, Disclosure, CopyableText } from '@keeco/components/basic';

import { ChevronRight, ScrollText } from 'lucide-react';
import type { AuditEntry } from '@keeco/shared/api';
import { formatFullDateTime } from '@keeco/shared/domain';
import {
  auditDetailText,
  buildAuditActivitySummary
} from '@keeco/plugins/libraries/console/client/pages/shared/auditDisplay';
import { platformAuditObject, platformAuditTitle } from './platformAuditDisplay';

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
  const title = entry ? platformAuditTitle(entry.action) : '';
  const content = entry && (entry.detail || Object.keys(entry.payload ?? {}).length > 0);
  const objectType = entry?.resourceType?.trim();
  return (
    <Drawer
      open={Boolean(entry) || missing}
      onClose={onClose}
      rootClassName="keeco-platform-drawer"
      title={
        <div className="platform-detail-heading">
          <ScrollText size={20} aria-hidden />
          <div>
            <strong>审计记录详情</strong>
            <small>{title}</small>
          </div>
        </div>
      }
      overlaySize="prompt"
      destroyOnHidden
      footer={
        <>
          <Button color="primary" variant="filled" onClick={onClose}>
            取消
          </Button>
          <Button type="primary" onClick={onClose}>
            完成
          </Button>
        </>
      }
    >
      {entry && summary ? (
        <>
          <p className="identity-audit-context">
            {summary.domain} · {formatFullDateTime(entry.createdAt)} · {timezone}
          </p>
          <dl className="platform-fields identity-audit-fields">
            <div>
              <dt>操作主体</dt>
              <dd>{entry.actorEmail || entry.actorId || '未记录'}</dd>
            </div>
            <div>
              <dt>企业</dt>
              <dd>{entry.tenantName || entry.tenantId || '未关联企业'}</dd>
            </div>
            <div>
              <dt>对象类型</dt>
              <dd>{objectType ? platformAuditObject(objectType) : '未记录'}</dd>
            </div>
            <div>
              <dt>动作代码</dt>
              <dd>
                <CopyableText value={entry.action} />
              </dd>
            </div>
            {content && (
              <div>
                <dt>记录内容</dt>
                <dd>
                  <pre className="identity-audit-payload">{auditDetailText(entry)}</pre>
                </dd>
              </div>
            )}
            <div>
              <dt>关联动作</dt>
              <dd>
                <Button type="link" onClick={() => onAction(entry.action)}>
                  筛选此动作
                  <ChevronRight size={16} aria-hidden />
                </Button>
              </dd>
            </div>
            {entry.tenantId && (
              <div>
                <dt>关联企业</dt>
                <dd>
                  <Button type="link" onClick={() => onTenant(entry.tenantId!)}>
                    筛选此企业
                    <ChevronRight size={16} aria-hidden />
                  </Button>
                </dd>
              </div>
            )}
            {objectType && entry.resourceId && (
              <div>
                <dt>关联对象</dt>
                <dd>
                  <Button type="link" onClick={() => onObject(objectType, entry.resourceId!)}>
                    按此对象筛选
                    <ChevronRight size={16} aria-hidden />
                  </Button>
                </dd>
              </div>
            )}
          </dl>
          <Disclosure className="identity-audit-identifiers">
            <Disclosure.Summary>记录标识</Disclosure.Summary>
            <dl className="platform-fields">
              {(
                [
                  ['记录 ID', entry.id],
                  ['企业 ID', entry.tenantId],
                  ['操作主体 ID', entry.actorId],
                  ['对象 ID', entry.resourceId]
                ] as const
              ).map(([name, id]) => (
                <div key={name}>
                  <dt>{name}</dt>
                  <dd>{id ? <CopyableText value={id} /> : '未记录'}</dd>
                </div>
              ))}
            </dl>
          </Disclosure>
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
