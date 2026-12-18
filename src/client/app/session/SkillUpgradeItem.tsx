import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { useSessionApi } from './SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { SessionItemView } from './types';

const labels = {
  pending: '待确认',
  approved: '已确认，待发布',
  publishing: '发布中',
  rejected: '已拒绝',
  published: '已发布',
  failed: '发布失败'
};

/** A real owner decision, recoverable by reading the same request after loss. */
export default function SkillUpgradeItem({
  item,
  requestId,
  onChanged
}: {
  item: SessionItemView;
  requestId: string;
  onChanged: () => void;
}) {
  const { decideSessionSkillUpgrade, getSessionSkillUpgrade } = useSessionApi();

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const scopeKey = `${item.sessionId}:${requestId}`;
  const [loaded, setLoaded] = useState<{
    key: string;
    value: Awaited<ReturnType<typeof getSessionSkillUpgrade>>;
  }>();
  const view = loaded?.key === scopeKey ? loaded.value : undefined;
  const setView = (value: Awaited<ReturnType<typeof getSessionSkillUpgrade>> | undefined) =>
    setLoaded(value ? { key: scopeKey, value } : undefined);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [pendingDecision, setPendingDecision] = useState<boolean>();
  const lock = useRef(false);
  const generation = useRef(0);
  const readSequence = useRef(0);
  useEffect(() => {
    generation.current += 1;
    lock.current = false;
    setBusy(false);
    setView(undefined);
    setError(undefined);
    setPendingDecision(undefined);
    return () => {
      generation.current += 1;
    };
  }, [item.sessionId, requestId]);
  const read = useCallback(async () => {
    const current = generation.current;
    const sequence = ++readSequence.current;
    const result = await getSessionSkillUpgrade(item.sessionId, requestId);
    if (current === generation.current && sequence === readSequence.current) {
      setView(result);
      if (result.upgrade.status !== 'pending') setPendingDecision(undefined);
    }
    return { result, current: current === generation.current };
  }, [item.sessionId, requestId]);
  useEffect(() => {
    const current = generation.current;
    void read().catch(() => {
      if (current === generation.current) setError('升级请求读取失败，可重试。');
    });
  }, [read, item.revision]);
  const decide = async (approved: boolean) => {
    if (lock.current) return;
    if (pendingDecision !== undefined && pendingDecision !== approved) return;
    lock.current = true;
    setBusy(true);
    setError(undefined);
    setPendingDecision(approved);
    const current = generation.current;
    try {
      await decideSessionSkillUpgrade(item.sessionId, requestId, approved);
      if (current !== generation.current) return;
      await read();
      if (current === generation.current) onChanged();
    } catch {
      if (current !== generation.current) return;
      try {
        const { result } = await read();
        if (current === generation.current) {
          setError(
            result.upgrade.status === 'pending'
              ? '决定尚未确认，可重试。'
              : '已读回当前状态；重试同一决定可继续发布。'
          );
        }
      } catch {
        if (current === generation.current) setError('决定结果待确认，请读回状态后重试。');
      }
    } finally {
      if (current === generation.current) {
        lock.current = false;
        setBusy(false);
      }
    }
  };
  const refresh = async () => {
    const current = generation.current;
    try {
      await read();
      if (current === generation.current) setError(undefined);
    } catch {
      if (current === generation.current) setError('升级请求读取失败。');
    }
  };
  return (
    <section className="sess-activity" aria-label={interfaceCopy('技能升级确认')}>
      <StatusNotice as="strong" tone="loading">
        {interfaceCopy('技能升级 · ')}
        {view ? labels[view.upgrade.status] : interfaceCopy('读取中…')}
      </StatusNotice>
      {view?.canApprove && view.upgrade.status === 'pending' && pendingDecision === undefined ? (
        <div className="keeco-decision-actions">
          <ControlButton
            htmlType="button"
            className="sess-chip-button keeco-decision-cancel"
            disabled={busy}
            onClick={() => void decide(false)}
          >
            {interfaceCopy('拒绝')}
          </ControlButton>
          <ControlButton
            htmlType="button"
            type="primary"
            className="sess-chip-button"
            disabled={busy}
            onClick={() => void decide(true)}
          >
            {interfaceCopy('确认发布')}
          </ControlButton>
        </div>
      ) : null}
      {view?.canApprove && view.upgrade.status === 'pending' && pendingDecision !== undefined ? (
        <ControlButton
          htmlType="button"
          className="sess-chip-button"
          disabled={busy}
          onClick={() => void decide(pendingDecision)}
        >
          {interfaceCopy('重试')}
          {pendingDecision ? interfaceCopy('确认发布') : interfaceCopy('拒绝')}
        </ControlButton>
      ) : null}
      {view?.canApprove && ['approved', 'publishing'].includes(view.upgrade.status) ? (
        <ControlButton
          htmlType="button"
          className="sess-chip-button"
          disabled={busy}
          onClick={() => void decide(true)}
        >
          {interfaceCopy('继续发布')}
        </ControlButton>
      ) : null}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
        </StatusNotice>
      ) : null}
      <ControlButton
        htmlType="button"
        className="sess-chip-button"
        disabled={busy}
        onClick={() => void refresh()}
      >
        {interfaceCopy('刷新状态')}
      </ControlButton>
    </section>
  );
}
