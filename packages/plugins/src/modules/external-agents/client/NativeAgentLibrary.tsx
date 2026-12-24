import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import type { ExternalAgentLibrary, ExternalAgentProvider } from '@keeco/contracts';
import { ListRow, PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { Button, ContentState, LoadFailure, StatusNotice } from '@keeco/components/basic';
import {
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  MessageSquare
} from 'lucide-react';
import { apiCommand, apiGet } from '@keeco/shared/api/client';
import { formatDateTime } from '@keeco/shared/dateTime';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { interfaceCopy as copy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import './NativeAgentLibrary.css';

export function NativeAgentLibrary({
  provider,
  name,
  onBack
}: {
  provider: ExternalAgentProvider;
  name: string;
  onBack: () => void;
}) {
  useInterfaceLanguage();
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    back.current?.focus();
  }, []);
  return (
    <section className="native-agent-library">
      <PageHeader
        title={copy('{{name}} 的项目与会话', { name })}
        back={{ onBack, label: copy('返回') }}
        leading={
          <Button
            ref={back}
            icon={<ArrowLeft size={17} aria-hidden />}
            aria-label={copy('返回')}
            onClick={onBack}
          />
        }
      />
      <NativeAgentProjects provider={provider} />
    </section>
  );
}

type NativeSession = ExternalAgentLibrary['sessions'][number];

function NativeAgentProjects({ provider }: { provider: ExternalAgentProvider }) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const treeId = useId();
  const [expanded, setExpanded] = useState<string | null>();
  const endpoint = `/api/v1/external-agents/${provider}/library`;
  const library = useQuery({
    queryKey: ['external-agent-library', authSubjectId(user), provider],
    queryFn: ({ signal }) =>
      apiGet<ExternalAgentLibrary & { resumeSupported: boolean }>(endpoint, { signal }),
    retry: false
  });
  const resume = useMutation({
    mutationFn: (nativeRef: string) =>
      apiCommand<{ sessionId: string }>(`/api/v1/external-agents/${provider}/library/continue`, {
        nativeRef
      })
  });
  const continueSession = (nativeRef: string) =>
    resume.mutate(nativeRef, {
      onSuccess: ({ sessionId }) => navigate(`/session/${encodeURIComponent(sessionId)}`)
    });
  if (library.isPending) return <ContentState title={copy('正在加载…')} busy />;
  if (library.isError || library.data.state === 'unavailable')
    return <LoadFailure title={copy('项目和会话加载未完成，请重试。')} onRetry={library.refetch} />;
  if (library.data.state === 'unsupported')
    return <ContentState title={copy('请在原应用中查看项目与会话。')} />;

  const { projects, sessions, truncated, resumeSupported } = library.data;
  const groups = new Map<string | null, { name: string; sessions: NativeSession[] }>();
  for (const project of projects) groups.set(project.path, { name: project.name, sessions: [] });
  const ungrouped: NativeSession[] = [];
  for (const session of sessions) {
    const path = session.projectPath;
    if (!path) {
      ungrouped.push(session);
      continue;
    }
    const group = groups.get(path);
    if (group) group.sessions.push(session);
    else groups.set(path, { name: path, sessions: [session] });
  }
  if (ungrouped.length) groups.set(null, { name: copy('未归入项目'), sessions: ungrouped });
  return (
    <>
      {truncated && (
        <StatusNotice as="p" tone="info">
          {copy('这里只显示部分记录。完整历史可在原应用中查看。')}
        </StatusNotice>
      )}
      {resume.isError && (
        <LoadFailure
          title={copy('会话打开失败，请重试')}
          onRetry={() => continueSession(resume.variables!)}
        />
      )}
      {groups.size === 0 && <ContentState title={copy('暂无项目与会话')} />}
      {groups.size > 0 && (
        <ul className="native-agent-projects">
          {[...groups].map(([path, group], index) => {
            const open = expanded === path;
            const panel = `${treeId}-${index}`;
            const Chevron = open ? ChevronDown : ChevronRight;
            const Mark = path === null ? MessageSquare : open ? FolderOpen : Folder;
            return (
              <li className="native-agent-project" key={path ?? ''}>
                <Button
                  className="native-agent-project-toggle"
                  aria-label={copy('{{name}}，{{count}} 个会话', {
                    name: group.name,
                    count: group.sessions.length
                  })}
                  aria-expanded={open}
                  aria-controls={panel}
                  title={path ?? undefined}
                  onClick={() => setExpanded(open ? undefined : path)}
                >
                  <Chevron size={16} aria-hidden />
                  <Mark size={17} aria-hidden />
                  <span>{group.name}</span>
                  <small aria-hidden>{group.sessions.length}</small>
                </Button>
                <div id={panel} hidden={!open} className="native-agent-project-content">
                  {open &&
                    (group.sessions.length ? (
                      <ul className="native-agent-project-sessions">
                        {group.sessions.map((entry) => (
                          <li key={entry.externalRef}>
                            <ListRow
                              actions={
                                resumeSupported &&
                                path && (
                                  <Button
                                    aria-label={copy('在 KeeCo 中继续 {{title}}', {
                                      title: entry.title
                                    })}
                                    loading={
                                      resume.isPending && resume.variables === entry.externalRef
                                    }
                                    disabled={resume.isPending}
                                    onClick={() => continueSession(entry.externalRef)}
                                  >
                                    {copy('在 KeeCo 中继续')}
                                  </Button>
                                )
                              }
                            >
                              <MessageSquare size={16} aria-hidden />
                              <span className="native-agent-session-title">{entry.title}</span>
                              {entry.updatedAt && (
                                // Sessions are sorted by updatedAt; showing it
                                // keeps the source app's recency visible.
                                <time
                                  className="native-agent-session-time"
                                  dateTime={entry.updatedAt}
                                >
                                  {formatDateTime(entry.updatedAt)}
                                </time>
                              )}
                            </ListRow>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <StatusNotice as="p" tone="info">
                        {copy('还没有项目会话')}
                      </StatusNotice>
                    ))}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
