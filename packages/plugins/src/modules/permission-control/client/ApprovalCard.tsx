import { SessionActionCard } from '@keeco/components/advanced/SessionActionCard';
import { DeviceActionIcon, DeviceReview } from './DeviceReview';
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
  const clock = request.device?.clock;
  const read = request.device?.readAccess;
  const data = read && request.device?.fields.find((field) => field.returnedData);
  const deviceFields = request.device?.fields.filter((field) => !clock || !field.clock);
  const decisions = (
    <>
      <ControlButton
        htmlType="button"
        className="sess-dock-button keeco-decision-cancel"
        type="text"
        mobileAction={mobile ? 'secondary' : undefined}
        disabled={busy}
        onClick={() => onDecide('rejected')}
      >
        {request.device ? interfaceCopy('取消') : interfaceCopy('拒绝')}
      </ControlButton>
      <ControlButton
        htmlType="button"
        className="sess-dock-button"
        mobileAction={mobile ? (taskPrimary ? 'secondary' : 'primary') : undefined}
        {...(taskPrimary ? { variant: 'outlined' as const } : { type: 'primary' as const })}
        icon={<Check size={15} aria-hidden />}
        disabled={busy || request.unavailable}
        onClick={() => onDecide('approved')}
      >
        {request.device?.confirmLabel ?? interfaceCopy('仅本次允许')}
      </ControlButton>
    </>
  );
  const unavailable = request.unavailable && (
    <StatusNotice as="p" tone="warning" className="sess-dock-error" role="alert">
      {interfaceCopy('调用内容暂时无法读取')}
    </StatusNotice>
  );
  const details = (
    <>
      {request.reviewIdentifiers?.length ? (
        <Disclosure className="sess-dock-permission-detail">
          <Disclosure.Summary>{interfaceCopy('查看技术详情')}</Disclosure.Summary>
          <dl className="sess-dock-permission-body">
            {request.reviewIdentifiers.map(({ label, value }, index) => (
              <div key={index}>
                <dt>{label}</dt>
                <dd>
                  <bdi>{value}</bdi>
                </dd>
              </div>
            ))}
          </dl>
        </Disclosure>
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
    </>
  );
  const actions = allowTaskPermission ? (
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
  );
  if (request.provider && !request.device) {
    const prefix = request.provider + ' · ';
    const title = request.action.startsWith(prefix)
      ? request.action.slice(prefix.length)
      : request.action;
    const fields = [
      ...(request.target ? [{ label: interfaceCopy('操作对象'), value: request.target }] : []),
      ...(request.fields ??
        request.changes.map((value) => ({ label: interfaceCopy('操作参数'), value }))),
      ...(request.executor ? [{ label: interfaceCopy('申请执行者'), value: request.executor }] : [])
    ];
    return (
      <SessionActionCard
        provider={request.provider}
        title={title}
        status={interfaceCopy('待确认')}
        label={interfaceCopy('需要确认：{{v0}}', { v0: request.action })}
        fields={fields}
        pager={pager}
        note={request.reason}
        actions={actions}
      >
        {unavailable}
        {request.more > 0 && (
          <span>{interfaceCopy('另有 {{count}} 项', { count: request.more })}</span>
        )}
        {details}
      </SessionActionCard>
    );
  }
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
            <DeviceActionIcon device={request.device} />
          ) : (
            <ShieldCheck size={20} />
          )}
        </span>
        <div className="sess-dock-title">
          <strong>
            {read
              ? interfaceCopy('KeeCo 申请使用{{capability}}', { capability: read.capability })
              : request.action}
          </strong>
          {read && <span className="device-read-action">{request.action}</span>}
          {request.target && <span className="sess-dock-target">{request.target}</span>}
        </div>
        <span className="sess-decision-status">{interfaceCopy(read ? '待授权' : '待确认')}</span>
        {pager}
      </header>
      {request.executor && <p>{interfaceCopy('申请执行者：{{v0}}', { v0: request.executor })}</p>}
      {unavailable}
      {request.reason ? <p className="sess-dock-reason">{request.reason}</p> : null}
      {request.device && (
        <>
          {!clock && request.device.message && (
            <p className="device-message" dir="auto">
              {request.device.message}
            </p>
          )}
          <dl className="device-review" aria-label={interfaceCopy('操作范围与参数')}>
            {data && (
              <div className="device-read-content">
                <dt>{data.label}</dt>
                <dd>{data.value}</dd>
              </div>
            )}
            {clock && (
              <div className="device-clock-review">
                <dt>{clock.caption}</dt>
                <dd>
                  <strong dir="ltr">{clock.time}</strong>
                  {request.device.message && <bdi>{request.device.message}</bdi>}
                </dd>
              </div>
            )}
            {deviceFields
              ?.filter((field) => field !== data)
              .map(({ label, value, masked }, index) => (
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
            {read?.pageSize && (
              <div>
                <dt>{interfaceCopy('每页最多')}</dt>
                <dd>{interfaceCopy('{{count}} 条', { count: read.pageSize })}</dd>
              </div>
            )}
          </dl>
          <div className="device-notes">
            <p className="device-hint">{request.device.hint}</p>
            {mobile &&
              request.category === 'device' &&
              request.device?.operation &&
              !clock?.handoff && (
                <DeviceReview
                  key={approvalOptionsKey(request.runId, request.callId, request.requestDigest)}
                  request={request}
                  busy={busy}
                  onDecide={onDecide}
                  {...(error ? { error } : {})}
                />
              )}
          </div>
          {request.device.reviewNote && (
            <Disclosure key={request.requestDigest} className="sess-dock-permission-detail">
              <Disclosure.Summary>{interfaceCopy('确认原因')}</Disclosure.Summary>
              <p className="sess-dock-reason" dir="auto">
                {request.device.reviewNote}
              </p>
            </Disclosure>
          )}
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
      {details}
      {actions}
    </article>
  );
}
