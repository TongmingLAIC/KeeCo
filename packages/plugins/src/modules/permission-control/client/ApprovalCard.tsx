import { SpectrumIcon } from '@keeco/shared/icons/SpectrumIcon';
import './DeviceApproval.css';
import { approvalOptionsKey } from '@keeco/shared/pluginUI/permissionControl';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { ReviewContent } from '@keeco/components/basic/ReviewContent';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { TaskPermissionAction } from './TaskPermissionAction';
import { Check, ShieldCheck } from 'lucide-react';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { useState } from 'react';
import type { ApprovalCardOwner } from '@keeco/shared/pluginUI/permissionControl';

export function ApprovalCard({
  request,
  inline = false,
  pager,
  busy,
  error,
  onDecide,
  allowTaskPermission
}: ApprovalCardOwner) {
  const [taskOffer, setTaskOffer] = useState<string | null>(null);
  const taskPrimary =
    allowTaskPermission &&
    taskOffer === approvalOptionsKey(request.runId, request.callId, request.requestDigest);
  const mobile = useMobileForm();
  const deviceActions = mobile && request.category === 'device';
  const decisions = (
    <>
      <ControlButton
        htmlType="button"
        className="sess-dock-button"
        type="text"
        mobileAction={deviceActions ? 'secondary' : undefined}
        disabled={busy}
        onClick={() => onDecide('rejected')}
      >
        {interfaceCopy('拒绝')}
      </ControlButton>
      <ControlButton
        htmlType="button"
        className="sess-dock-button"
        mobileAction={deviceActions ? (taskPrimary ? 'secondary' : 'primary') : undefined}
        {...(taskPrimary ? { variant: 'outlined' as const } : { type: 'primary' as const })}
        icon={<Check size={15} aria-hidden />}
        disabled={busy || request.unavailable}
        onClick={() => onDecide('approved')}
      >
        {interfaceCopy('仅本次允许')}
      </ControlButton>
    </>
  );
  return (
    <article
      className="sess-dock-page"
      data-kind="approval"
      data-device={request.category === 'device' || undefined}
      data-inline={inline || undefined}
      aria-label={interfaceCopy('需要确认：{{v0}}', { v0: request.action })}
    >
      <header className="sess-dock-head">
        <span className="sess-dock-icon" aria-hidden>
          {request.device ? (
            <SpectrumIcon name={request.device.icon} size={36} />
          ) : (
            <ShieldCheck size={20} />
          )}
        </span>
        <div className="sess-dock-title">
          <strong>{request.action}</strong>
          {request.target && <span className="sess-dock-target">{request.target}</span>}
        </div>
        <span className="sess-decision-status">{interfaceCopy('待确认')}</span>
        {pager}
      </header>
      {request.executor && <p>{interfaceCopy('申请执行者：{{v0}}', { v0: request.executor })}</p>}
      {request.unavailable && (
        <StatusNotice as="p" tone="warning" className="sess-dock-error" role="alert">
          {interfaceCopy('调用内容暂时无法读取')}
        </StatusNotice>
      )}
      {request.reason ? <p className="sess-dock-reason">{request.reason}</p> : null}
      {request.device && (
        <>
          {request.device.message && (
            <p className="device-message" dir="auto">
              {request.device.message}
            </p>
          )}
          <dl className="device-review" aria-label={interfaceCopy('操作范围与参数')}>
            {request.device.fields.map(({ label, value, masked }, index) => (
              <div key={index}>
                <dt>{label}</dt>
                <dd>
                  {masked && masked !== value ? (
                    <Disclosure>
                      <Disclosure.Summary aria-label={interfaceCopy('核对完整号码')}>
                        <bdi className="device-masked" dir="ltr">
                          {masked}
                        </bdi>
                      </Disclosure.Summary>
                      <bdi dir="ltr">{value}</bdi>
                    </Disclosure>
                  ) : (
                    <bdi>{value}</bdi>
                  )}
                </dd>
              </div>
            ))}
          </dl>
          <p className="device-hint">{request.device.hint}</p>
        </>
      )}
      {request.changes.length ? (
        <ul className="sess-dock-changes" aria-label={interfaceCopy('操作范围与参数')}>
          {request.changes.map((change, index) => (
            <li key={index}>{change}</li>
          ))}
          {request.more ? (
            <li className="sess-dock-more">
              {interfaceCopy('另有 {{count}} 项', { count: request.more })}
            </li>
          ) : null}
        </ul>
      ) : null}
      {request.fileChange ? (
        <ReviewContent
          label={interfaceCopy('修改内容')}
          sections={[
            {
              label: interfaceCopy('修改前'),
              content: request.fileChange.before ?? interfaceCopy('文件尚不存在')
            },
            { label: interfaceCopy('修改后'), content: request.fileChange.after }
          ]}
        />
      ) : null}
      {request.fileContent !== undefined ? (
        <ReviewContent
          label={request.contentLabel ?? interfaceCopy('写入内容')}
          sections={[{ content: request.fileContent }]}
        />
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" className="sess-dock-error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
      {allowTaskPermission ? (
        <TaskPermissionAction
          runId={request.runId}
          callId={request.callId}
          digest={request.requestDigest}
          busy={busy || !!request.unavailable}
          onAllowTask={(offerDigest) => onDecide('task', offerDigest)}
          onOffer={setTaskOffer}
        >
          {decisions}
        </TaskPermissionAction>
      ) : (
        <footer className="sess-dock-actions">{decisions}</footer>
      )}
    </article>
  );
}
