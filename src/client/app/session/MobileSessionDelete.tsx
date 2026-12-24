import { useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { Modal } from '@keeco/components/basic';
import { ApiError } from '@keeco/shared/api/errors';
import { getSessionGeneration, isSessionAttemptPending } from '@keeco/shared/api/session';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId, authSubjectKind } from '@keeco/shared/auth/subject';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { deleteSession, getSessionDetail } from './sessionApi';
import { announceSessionMetadataChanged } from '../plugins/sessionMetadata';
import { useSessionPins } from '@keeco/shared/hooks/sessionOrganization';
import { sessionTitle } from '@keeco/shared/sessionTitle';

export function MobileSessionDelete({
  sessions,
  onCancel,
  onComplete
}: {
  sessions: readonly { id: string; title: string; revision?: number | undefined }[];
  onCancel: () => void;
  onComplete: (deleted: string[], error?: string) => void;
}) {
  useInterfaceLanguage();
  const pins = useSessionPins();
  const { user, status } = useAuth();
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const subject = authSubjectId(user);
  const identity = JSON.stringify([authSubjectKind(user), subject, pins.identity]);
  // A background history refresh must not substitute newer revisions after confirmation.
  const [selection] = useState(() => ({
    identity,
    generation: getSessionGeneration(),
    rows: [...new Map(sessions.map((row) => [row.id, row])).values()]
  }));
  const { rows } = selection;
  const [busy, setBusy] = useState(false);
  const working = useRef(false);
  const activePath = useRef<string | null>(null);
  const authorized = status === 'authenticated' && !!subject && identity === selection.identity;
  useLayoutEffect(() => {
    if (!authorized) {
      onCancel();
      return;
    }
    activePath.current = pathname;
    return () => {
      activePath.current = null;
    };
  }, [authorized, pathname, onCancel]);

  function current() {
    if (!activePath.current) return false;
    if (getSessionGeneration() === selection.generation && !isSessionAttemptPending()) return true;
    onCancel();
    return false;
  }

  async function confirm() {
    if (working.current || !rows.length || !current()) return;
    working.current = true;
    setBusy(true);
    const deleted: string[] = [];
    let reason = '';
    for (const row of rows) {
      if (!current()) return;
      try {
        let revision = row.revision;
        if (revision === undefined) {
          const detail = await getSessionDetail(row.id);
          if (!current()) return;
          if (
            detail.session.id !== row.id ||
            detail.role !== 'owner' ||
            detail.session.remoteAccess
          )
            throw new Error(interfaceCopy('会话访问权限已失效'));
          revision = detail.session.revision;
        }
        const result = await deleteSession(row.id, revision);
        if (result.lifecycle !== 'tombstoned') throw new Error(interfaceCopy('操作失败，请重试。'));
        deleted.push(row.id);
      } catch (error) {
        reason ||= (error instanceof Error && error.message) || interfaceCopy('操作失败，请重试。');
        if (error instanceof ApiError && error.isUnauthorized) break;
      }
    }
    if (!current()) return;
    const remaining = rows.length - deleted.length;
    let error = remaining
      ? interfaceCopy('有 {{count}} 个会话未删除。{{reason}}', { count: remaining, reason })
      : '';
    if (deleted.length) {
      try {
        pins.setPinned(deleted, false);
      } catch (cause) {
        error ||= cause instanceof Error ? cause.message : interfaceCopy('操作失败，请重试。');
      }
      const open = deleted.find(
        (id) => activePath.current === `/session/${encodeURIComponent(id)}`
      );
      announceSessionMetadataChanged(open ?? deleted[0]!);
      if (open) navigate('/session', { replace: true });
    }
    if (error) onComplete(deleted, error);
    else onComplete(deleted);
  }

  return (
    <Modal
      open={authorized}
      overlaySize="compact"
      confirmationTone="danger"
      title={
        rows.length === 1
          ? interfaceCopy('删除会话？')
          : interfaceCopy('删除 {{count}} 个会话？', { count: rows.length })
      }
      confirmLoading={busy}
      closable={!busy}
      keyboard={!busy}
      cancelButtonProps={{ disabled: busy }}
      okButtonProps={{ danger: true, disabled: busy || !rows.length }}
      okText={interfaceCopy('删除')}
      cancelText={interfaceCopy('取消')}
      onCancel={() => {
        if (!working.current) onCancel();
      }}
      onOk={() => void confirm()}
    >
      <p className="sess-confirm-impact">
        {interfaceCopy(
          '所选会话将从列表中消失，历史消息、草稿和附件将无法再访问。此操作不可撤销。'
        )}
      </p>
      {rows.length === 1 && (
        <dl className="sess-confirm-summary">
          <dt>{interfaceCopy('会话')}</dt>
          <dd>{sessionTitle(rows[0]!)}</dd>
        </dl>
      )}
    </Modal>
  );
}
