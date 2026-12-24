import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { SessionMemberNote } from './SessionMemberNote';
import { useSessionApi } from './SessionAccess';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
/**
 * 统一 Session — ParticipantPane: on-demand participants (US10/US11; UX §7).
 * The roster comes from the session's OWN membership authority
 * (`GET /api/v1/sessions/:id/members`) — the same rows invites and revokes
 * write. The collaboration roster is not consulted: it retires with its
 * package. Sessions without other members still show the viewer's own role,
 * honestly.
 */

import type { JSX } from 'react';

import { useContext, useEffect, useMemo, useState } from 'react';
import { ApiError } from '@keeco/shared/api';
import { AuthContext } from '@keeco/shared/auth/AuthContext';
import { discussionAuthor } from './discussionAuthor';

import type { SessionDetail, SessionItemView, SessionMemberView } from './types';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';

const roleNames: Record<string, string> = {
  owner: '所有者',
  editor: '编辑者',
  reviewer: '审核者',
  viewer: '查看者'
};

const memberStatusNames: Record<SessionMemberView['status'], string> = {
  active: '活跃',
  invited: '已邀请',
  removed: '已移除'
};

interface ParticipantPaneProps {
  sessionId: string | null;
  detail?: SessionDetail | null;
  role?: string | null;
  policyRevision?: number;
  allowNotes?: boolean;
  audienceOnly?: boolean;
  visibleItems?: Readonly<Record<string, SessionItemView>>;
}

export default function ParticipantPane({
  sessionId,
  detail,
  role,
  policyRevision,
  allowNotes,
  audienceOnly,
  visibleItems
}: ParticipantPaneProps): JSX.Element | null {
  const { listSessionMembers } = useSessionApi();
  const viewer = useContext(AuthContext)?.user;
  const names = useMemo(() => {
    const result = new Map<string, string>();
    for (const item of Object.values(visibleItems ?? {})) {
      if (item.sessionId !== sessionId) continue;
      const author = discussionAuthor(item);
      if (author?.name) result.set(author.id, author.name);
    }
    if (viewer?.id) result.set(viewer.id, viewer.name || '你');
    return result;
  }, [sessionId, visibleItems, viewer]);
  const roleName = (value?: string | null) =>
    value ? interfaceCopy(roleNames[value] ?? value) : '…';

  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [roster, setRoster] = useState<{ sessionId: string; members: SessionMemberView[] } | null>(
    null
  );
  const current = roster?.sessionId === sessionId ? roster?.members : null;
  const members = audienceOnly ? current?.filter((m) => m.status === 'active') : current;
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string>();
  const [reload, setReload] = useState(0);

  useEffect(() => {
    setLoaded(false);
    setError(undefined);
    if (!sessionId) return;
    let cancelled = false;
    void (async () => {
      try {
        const roster = await listSessionMembers(sessionId);
        if (!cancelled) setRoster({ sessionId, members: roster.members });
      } catch (error) {
        if (!cancelled) {
          setRoster(null);
          setError(
            error instanceof ApiError && error.status === 404
              ? '会话不可访问，请刷新会话。'
              : '参与方读取失败，请重试。'
          );
        }
      } finally {
        if (!cancelled) setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [sessionId, policyRevision, reload]);

  if (!sessionId) return null;
  return (
    <section className="sess-participant-pane" aria-label={interfaceCopy('参与方')}>
      {!audienceOnly && <h3>{interfaceCopy('参与方')}</h3>}
      {!audienceOnly && (
        <p className="sess-participant-self">
          {interfaceCopy('我的角色：')}
          {roleName(role ?? detail?.role)}
        </p>
      )}
      {error ? (
        <StatusNotice as="p" tone="error" role="alert">
          {error}
          <ControlButton htmlType="button" onClick={() => setReload((current) => current + 1)}>
            {interfaceCopy('重试')}
          </ControlButton>
        </StatusNotice>
      ) : null}
      {members ? (
        members.length > 0 ? (
          <ul>
            {members.map((member) => (
              <li key={`${member.principalType}:${member.principalId}`} data-status={member.status}>
                <span title={member.principalId}>
                  {(member.principalType === 'human' && names.get(member.principalId)) ||
                    (member.principalType === 'agent' ? 'Agent' : interfaceCopy('成员')) +
                      ' · ' +
                      member.principalId.slice(-8)}
                </span>{' '}
                · {roleName(member.role)}
                {member.status !== 'active'
                  ? ` · ${interfaceCopy(memberStatusNames[member.status] ?? member.status)}`
                  : ''}
              </li>
            ))}
          </ul>
        ) : (
          <p className="sess-participant-none">{interfaceCopy('当前会话没有其他成员。')}</p>
        )
      ) : error ? null : loaded ? (
        <StatusNotice as="p" tone="neutral" className="sess-participant-none">
          {interfaceCopy('暂无成员信息。')}
        </StatusNotice>
      ) : (
        <ContentState busy title={interfaceCopy('读取中…')} className="sess-participant-none" />
      )}
      {allowNotes &&
        members &&
        (hostCapability('hostProcesses') ||
          members.filter((m) => m.status === 'active').length > 1) &&
        (role === 'owner' || role === 'editor') &&
        typeof policyRevision === 'number' && (
          <SessionMemberNote
            key={sessionId}
            sessionId={sessionId}
            policyRevision={policyRevision}
            ready={loaded}
            visibleItems={visibleItems}
            actorId={viewer?.id}
          />
        )}
    </section>
  );
}
