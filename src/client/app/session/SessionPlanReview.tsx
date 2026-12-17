import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useSessionApi } from './SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useEffect, useRef, useState } from 'react';
import type { SessionPlanReference, SessionPlanReview as Plan } from '@keeco/contracts';
import { Modal } from '@keeco/components/basic';
import { Button } from '@keeco/components/basic/Controls';
import SessionMessageText from './SessionMessageText';

export function SessionPlanReview({
  sessionId,
  projectId,
  revision,
  active,
  disabledReason,
  onExecute,
  onRevise
}: {
  sessionId: string;
  projectId: string | null;
  revision: string;
  active: boolean;
  disabledReason?: string;
  onExecute(reference: SessionPlanReference): Promise<boolean | undefined>;
  onRevise(): void;
}) {
  const { getSessionPlanReview } = useSessionApi();

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [plan, setPlan] = useState<Plan | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const pending = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setPlan(null);
    setOpen(false);
    setError('');
    if (!active)
      void getSessionPlanReview(sessionId, controller.signal)
        .then(({ plan }) => {
          if (!controller.signal.aborted) setPlan(plan);
        })
        .catch((cause) => {
          if (!controller.signal.aborted)
            setError(cause instanceof Error ? cause.message : '方案读取失败');
        });
    return () => controller.abort();
  }, [sessionId, revision, active, reload]);
  if (error)
    return (
      <StatusNotice as="p" tone="error" className="sess-notice" role="alert">
        {error}
        <Button onClick={() => setReload((n) => n + 1)}>{interfaceCopy('重试')}</Button>
      </StatusNotice>
    );
  if (!plan || active) return null;
  if (plan.reference.projectId !== projectId)
    return (
      <StatusNotice as="p" tone="warning" className="sess-notice">
        {interfaceCopy('会话项目已改变，请重新整理方案。')}
        <Button variant="outlined" onClick={onRevise}>
          {interfaceCopy('继续规划')}
        </Button>
      </StatusNotice>
    );
  return (
    <div className="sess-plan-review">
      <Button className="sess-text-button" onClick={() => setOpen(true)}>
        {interfaceCopy('审阅实施方案')}
      </Button>
      <Modal
        title={interfaceCopy('实施方案')}
        overlaySize="reading"
        open={open}
        onCancel={() => !busy && setOpen(false)}
        footer={[
          <Button
            variant="outlined"
            key="revise"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              onRevise();
            }}
          >
            {interfaceCopy('继续完善方案')}
          </Button>,
          <Button
            key="execute"
            type="primary"
            disabled={busy || Boolean(disabledReason)}
            title={disabledReason}
            onClick={async () => {
              if (pending.current || disabledReason) return;
              pending.current = true;
              setBusy(true);
              try {
                await onExecute(plan.reference);
                setOpen(false);
              } finally {
                pending.current = false;
                setBusy(false);
              }
            }}
          >
            {busy ? interfaceCopy('正在提交…') : interfaceCopy('按此方案执行')}
          </Button>
        ]}
      >
        <div className="sess-plan-document">
          <SessionMessageText text={plan.markdown} />
        </div>
        <p className="sess-muted">
          {interfaceCopy('执行将沿用输入框中选择的模型、技能和审批设置，草稿及附件会保留。')}
        </p>
        {disabledReason && (
          <StatusNotice as="p" tone="warning" role="status">
            {disabledReason}
          </StatusNotice>
        )}
      </Modal>
    </div>
  );
}
