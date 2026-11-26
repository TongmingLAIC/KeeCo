import { approvalOptionsKey } from '@keeco/shared/pluginUI/permissionControl';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { Disclosure } from '@keeco/components/basic/Disclosure';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useState, type ReactNode } from 'react';
import { Button } from '@keeco/components/basic/Controls';
import { apiGet } from '@keeco/shared/api';
interface Offer {
  title: string;
  taskScope?: { title: string; expiresAt: string };
  scopeLabel: string;
  canRemember: boolean;
  canAllowTask?: boolean;
  confirmationRequired?: boolean;
  accountAuthorized?: boolean;
  capability: string;
  executorKey: string;
  executorName?: string;
}
export interface PermissionOptions {
  requestKey: string;
  ready: boolean;
  delegationOnly: boolean;
  /** Prefer a bounded task scope or the shortest available grant. */
  taskPrimary: boolean;
}
export function PersistentPermissionAction({
  runId,
  callId,
  digest,
  busy,
  onAllow,
  onAllowTask,
  onOptions,
  children
}: {
  runId: string;
  callId: string;
  digest: string;
  busy: boolean;
  onAllow: (offerDigest: string) => void;
  onAllowTask?: (offerDigest: string) => void;
  onOptions?: (value: PermissionOptions | null) => void;
  children?: ReactNode;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const requestKey = approvalOptionsKey(runId, callId, digest);
  const canAllowTask = !!onAllowTask;
  const [result, setResult] = useState<{
    requestKey: string;
    offer: Offer | null;
    offerDigest: string;
    taskPrimary: boolean;
    error: boolean;
  }>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    const controller = new AbortController();
    setResult(undefined);
    onOptions?.(null);
    void apiGet<{ offer: Offer | null; offerDigest: string }>(
      `/api/v1/runs/${encodeURIComponent(runId)}/approvals/${encodeURIComponent(callId)}/persistent-offer`,
      { signal: controller.signal }
    )
      .then((r) => {
        if (current) {
          const delegationOnly =
            !!r.offer && !r.offer.accountAuthorized && !r.offer.confirmationRequired;
          const taskPrimary =
            !!r.offer?.canAllowTask && canAllowTask && (!!r.offer.taskScope || delegationOnly);
          setResult({
            requestKey,
            offer: r.offer,
            offerDigest: r.offerDigest,
            taskPrimary,
            error: false
          });
          onOptions?.({ requestKey, ready: true, delegationOnly, taskPrimary });
        }
      })
      .catch(() => {
        if (current) {
          setResult({ requestKey, offer: null, offerDigest: '', taskPrimary: false, error: true });
          onOptions?.({ requestKey, ready: false, delegationOnly: false, taskPrimary: false });
        }
      });
    return () => {
      current = false;
      controller.abort();
    };
  }, [runId, callId, digest, requestKey, retry, onOptions, canAllowTask]);
  const decisions = <footer className="sess-dock-actions">{children}</footer>;
  if (!result || result.requestKey !== requestKey)
    return (
      <>
        <StatusNotice as="p" tone="loading" className="sess-dock-scope" role="status">
          {interfaceCopy('正在读取授权选项…')}
        </StatusNotice>
        {decisions}
      </>
    );
  if (result.error)
    return (
      <>
        <StatusNotice as="p" tone="warning" className="sess-dock-scope" role="alert">
          {interfaceCopy('授权选项暂时无法读取。')}
          <Button type="text" disabled={busy} onClick={() => setRetry((value) => value + 1)}>
            {interfaceCopy('重试')}
          </Button>
        </StatusNotice>
        {decisions}
      </>
    );
  const { offer, offerDigest, taskPrimary } = result;
  if (
    !offer ||
    (offer.accountAuthorized && !offer.taskScope) ||
    (!offer.canRemember && !offer.canAllowTask)
  )
    return decisions;
  const executor = offer.executorName ?? interfaceCopy('当前智能体');
  const taskButton = offer.canAllowTask && onAllowTask && (
    <Button
      type={taskPrimary ? 'primary' : 'text'}
      htmlType="button"
      disabled={busy}
      onClick={() => onAllowTask(offerDigest)}
    >
      {interfaceCopy(offer.taskScope ? '允许本任务' : '允许本轮任务')}
    </Button>
  );
  return (
    <>
      {offer.taskScope && <p className="sess-dock-scope">{offer.scopeLabel}</p>}
      <footer className="sess-dock-actions">
        <Disclosure className="sess-dock-permission-detail">
          <Disclosure.Summary>{interfaceCopy('授权范围')}</Disclosure.Summary>
          <div className="sess-dock-permission-body">
            <strong>{offer.title}</strong>
            <p>{interfaceCopy('执行者：{{executor}}', { executor })}</p>
            {!offer.taskScope && <p>{offer.scopeLabel}</p>}
            {offer.taskScope && (
              <p>
                {interfaceCopy('任务结束时失效，最晚 {{time}}。', {
                  time: new Date(offer.taskScope.expiresAt).toLocaleString()
                })}
              </p>
            )}
            {offer.confirmationRequired && <p>{interfaceCopy('后续操作仍按执行权限确认。')}</p>}
            {!taskPrimary && taskButton}
            {offer.canRemember && (
              <Button
                type="text"
                htmlType="button"
                disabled={busy}
                onClick={() => onAllow(offerDigest)}
              >
                {interfaceCopy('允许并记住此能力')}
              </Button>
            )}
          </div>
        </Disclosure>
        {children}
        {taskPrimary && taskButton}
      </footer>
    </>
  );
}
