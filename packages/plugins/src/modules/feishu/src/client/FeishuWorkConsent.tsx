import { ClipboardCheck, Mail, MessagesSquare } from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  feishuWorkAccess,
  type FeishuPermissionReport,
  type FeishuWorkSource
} from '@keeco/contracts';
import { Button, Checkbox, StatusNotice } from '@keeco/components/basic';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { WorkScopeHelp, workScopeSummary } from './FeishuConsentReview';
import './FeishuWorkConsent.css';

const choices = [
  { id: 'chat', title: '群消息', Icon: MessagesSquare },
  { id: 'mail', title: '飞书邮件', Icon: Mail },
  { id: 'approval', title: '我的审批', Icon: ClipboardCheck }
] as const;

export function FeishuWorkConsent({
  report,
  installationId,
  selected,
  onSelect,
  purchase,
  needsPurchaseGrant,
  disabled,
  onRequest
}: {
  report: FeishuPermissionReport;
  installationId: string;
  selected: FeishuWorkSource[];
  onSelect: (sources: FeishuWorkSource[]) => void;
  purchase: boolean;
  needsPurchaseGrant: boolean;
  disabled: boolean;
  onRequest: (selected: FeishuWorkSource[]) => void;
}) {
  const { missing, enable, unavailable } = feishuWorkAccess(report, selected);
  const app = report.identities.find((row) => row.id === report.selectedId)?.clientId;
  const settings = new URLSearchParams({
    view: 'settings',
    pane: 'feishu',
    installationId,
    connectionId: report.selectedId!,
    sources: selected.join(','),
    ...(purchase && selected.includes('approval') && { purchase: '1' })
  });
  return (
    <div className="feishu-work-consent">
      <div>
        <strong>{copy('选择 KeeBot 要预读的资料')}</strong>
        <p>{copy('可以多选。授权后还需在 KeeBot 确认范围和时间，才会开始预读。')}</p>
      </div>
      <div className="feishu-work-choices" role="group" aria-label={copy('预读资料')}>
        {choices.map(({ id, title, Icon }) => {
          const state = feishuWorkAccess(report, [id]);
          const ready = !state.unavailable && !state.missing.length && !state.enable.length;
          return (
            <Checkbox
              key={id}
              className="feishu-work-choice"
              checked={selected.includes(id)}
              disabled={disabled}
              onChange={({ target }) =>
                onSelect(target.checked ? [...selected, id] : selected.filter((s) => s !== id))
              }
            >
              <Icon size={19} aria-hidden />
              <span>
                <strong>{copy(title)}</strong>
                <small data-ready={ready}>
                  {copy(
                    state.unavailable
                      ? '缺少工具'
                      : state.missing.length
                        ? '待授权'
                        : state.enable.length
                          ? '待启用工具'
                          : '权限已就绪'
                  )}
                </small>
              </span>
            </Checkbox>
          );
        })}
      </div>
      <div aria-live="polite">
        {selected.length > 0 &&
          (unavailable ? (
            <StatusNotice tone="warning">
              {copy('当前连接缺少所需的只读工具，请检查飞书插件的权限或取消相应来源。')}
            </StatusNotice>
          ) : missing.length ? (
            <div className="feishu-work-next">
              <div>
                <strong>{copy('申请只读访问')}</strong>
                <p>{workScopeSummary(selected, missing)}</p>
                <p>
                  {copy(
                    '保留已有授权，并申请保持登录。若飞书无法授予权限，可展开下方清单联系管理员。'
                  )}
                </p>
                <WorkScopeHelp missing={missing} app={app} />
              </div>
              <Button type="primary" disabled={disabled} onClick={() => onRequest(selected)}>
                {copy('前往飞书授权')}
              </Button>
            </div>
          ) : enable.length ? (
            <div className="feishu-work-next">
              <p>
                {copy(
                  '已获飞书授权。将在 KeeCo 启用 {{names}}。同一模块中已有读取权限的工具也会可用。',
                  { names: enable.map(([, label]) => copy(label)).join('、') }
                )}
              </p>
              <Button type="primary" disabled={disabled} onClick={() => onRequest(selected)}>
                {copy('启用所选只读工具')}
              </Button>
            </div>
          ) : needsPurchaseGrant ? (
            <StatusNotice tone="info">
              {copy(
                '个人审批权限已就绪。请在下方「自建应用与采购预审」中授权读取采购审批和预算表。'
              )}
            </StatusNotice>
          ) : (
            <div className="feishu-work-next">
              <p>{copy('所选读取权限和工具已就绪，请在 KeeBot 预览后确认启用。')}</p>
              {!disabled && (
                <Link to={'/kee?' + settings.toString()}>{copy('在 KeeBot 设置预读')}</Link>
              )}
            </div>
          ))}
      </div>
    </div>
  );
}
