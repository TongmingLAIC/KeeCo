import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { keeBotLogoUrl } from '@keeco/shared/assets/logos';
import { PageHeader } from '@keeco/components/advanced';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { apiRequest } from '@keeco/shared/api/client';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { useRecordHomeWorkspace } from '@keeco/shared/systemAppearance/homeRecentUsage';
import { KeeBadge, KeeLoadFailure } from './KeeCard';
import { DEFAULT_CONVERSATION_SHARE, KeeConversation } from './KeeConversation';
import { KeePanel, useKeeActivity, useKeeBinding, useKeeWaiting } from './KeePanel';
import {
  keeView,
  pendingCount,
  type Count,
  type KeeBinding,
  type KeePanelView,
  type QuietHours
} from './workspace';
import './KeePage.css';

export { keeView, keeViews } from './workspace';
export type { KeePanelView } from './workspace';

const bindingPath = '/api/v1/resident-agents/keeco.kee';

export type KeeSessionRenderer = (
  id: string,
  conversation: {
    profile: { name: string; avatarUrl: string };
    greeting: string;
    onAdmissionBlocked: (blocked: boolean) => void;
    heading: ReactNode;
    scrollIntro?: ReactNode;
  }
) => ReactNode;

export default function KeePage({
  session,
  running,
  runningTasks
}: {
  session: KeeSessionRenderer;
  running: Count;
  runningTasks: ReactNode;
}) {
  useInterfaceLanguage();
  const model = useUserDefaultModel();
  const { user, status } = useAuth();
  const [search, setSearch] = useSearchParams();
  const [blockedHomeId, setBlockedHomeId] = useState<string | null>(null);
  const [conversationShare, setConversationShare] = useState(DEFAULT_CONVERSATION_SHARE);
  const scope = [user?.tenantId, authSubjectId(user)];
  const client = useQueryClient();
  const bindingKey = ['kee', ...scope];
  const authenticated = status === 'authenticated';
  const binding = useKeeBinding(scope, bindingKey, authenticated);
  const changeStatus = useMutation({
    mutationFn: (next: KeeBinding['status']) =>
      apiRequest<KeeBinding>(bindingPath, { method: 'PATCH', body: { status: next } }),
    onSuccess: (next) => client.setQueryData(bindingKey, next)
  });
  const quietHours = useMutation({
    mutationFn: (next: QuietHours | null) =>
      apiRequest<KeeBinding>(bindingPath, { method: 'PATCH', body: { quietHours: next } }),
    onSuccess: (next) => client.setQueryData(bindingKey, next)
  });
  const homeSessionId = binding.data?.homeSessionId;
  const onAdmissionBlocked = useCallback(
    (blocked: boolean) => setBlockedHomeId(blocked ? (homeSessionId ?? null) : null),
    [homeSessionId]
  );
  const id = authenticated && !binding.isError ? binding.data?.installationId : undefined;
  useRecordHomeWorkspace(user, 'kee', Boolean(id));
  const activity = useKeeActivity(scope, id);
  const waiting = useKeeWaiting(scope, id);

  if (status === 'unauthenticated')
    return <GuestAccessEmpty description={copy('登录后使用 KeeBot')} />;
  if (binding.isError)
    return <KeeLoadFailure title={copy('KeeBot 暂时无法加载')} retry={binding.refetch} />;
  if (!id || !binding.data) return <ContentState busy title={copy('正在打开 KeeBot')} />;

  const resident = binding.data;
  const activityPages = activity.isError ? undefined : activity.data?.pages;
  const runs = activityPages?.flatMap((page) => page.runs) ?? [];
  const waitingPages = waiting.isError ? undefined : waiting.data?.pages;
  const sessions =
    waitingPages &&
    Array.from(
      new Map(
        waitingPages.flatMap((page) =>
          page.sessions.map((row) => [row.detail.session.id, row] as const)
        )
      ).values()
    );
  const failures = waitingPages?.reduce((total, page) => total + page.failed, 0) ?? 0;
  const blocked = blockedHomeId === resident.homeSessionId || model.data?.available === false;
  const displayStatus =
    resident.status === 'paused'
      ? ({ label: '已暂停', tone: 'neutral' } as const)
      : runs.some(({ status: run }) => ['running', 'pending', 'canceling'].includes(run))
        ? ({ label: '工作中', tone: 'info' } as const)
        : sessions?.some(({ detail }) => detail.session.id === resident.homeSessionId)
          ? ({ label: '等待本人', tone: 'warning' } as const)
          : blocked
            ? ({ label: '受阻', tone: 'error' } as const)
            : ({ label: '就绪', tone: 'success' } as const);

  // The auxiliary views' sub-tab stays a shareable address on this surface.
  const view = keeView(search.get('view'));
  const openView = (next: KeePanelView) =>
    setSearch(
      (previous) => {
        const params = new URLSearchParams(previous);
        params.set('view', next);
        return params;
      },
      { replace: true }
    );

  return (
    <div className="kee-page keeco-toolbar-options">
      <div className="kee-page-layout">
        <div className="kee-page-heading">
          <PageHeader
            className="kee-header"
            title="KeeBot"
            actions={
              displayStatus.tone !== 'success' && (
                <KeeBadge tone={displayStatus.tone} live>
                  {copy(displayStatus.label)}
                </KeeBadge>
              )
            }
          />
          {model.data?.available === false && (
            <StatusNotice tone="warning" role="status">
              <Link to="/settings/models">{copy('配置模型后使用 KeeBot')}</Link>
            </StatusNotice>
          )}
        </div>
        {/* The main session stays resident; the auxiliary views live only in
            the panel beside it (or in the session window's KeeBot main tab). */}
        <div className="kee-page-workspace">
          <KeeConversation
            share={conversationShare}
            onResize={setConversationShare}
            renderSession={(heading) =>
              session(resident.homeSessionId, {
                profile: { name: 'KeeBot', avatarUrl: keeBotLogoUrl },
                greeting: resident.greeting,
                onAdmissionBlocked,
                heading
              })
            }
          />
          <div className="kee-side-panel">
            <KeePanel running={running} runningTasks={runningTasks} view={view} onViewChange={openView} />
          </div>
        </div>
      </div>
    </div>
  );
}
