import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { ContentState } from '@keeco/components/basic/ContentState';
import { StatusNotice } from '@keeco/components/basic/StatusNotice';
export { AgendaSourceStatus } from './source-status';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { Context, Service } from '@keeco/cordis';
import {
  Component,
  Suspense,
  lazy,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react';
import { useAuth } from '@keeco/shared/auth';
import { apiGet, apiCommand } from '@keeco/shared/api/client';
import { Link, Navigate, useNavigate, useLocation } from 'react-router-dom';
import {
  peekAgendaRecording,
  queueAgendaRecording,
  type AgendaRecordingRequest
} from './recording-request';
import type { AgendaHandoffProps } from './handoff';
import type { AgendaEventCardProps } from './card';
import { Button } from '@keeco/components/basic';
import { CalendarClock } from 'lucide-react';
import { SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import './agenda.css';

declare module '@keeco/cordis' {
  interface Context {
    meetingAgendaUI: AgendaUIRegistry;
  }
}
export class AgendaUIRegistry extends Service {
  active = false;
  private listeners = new Set<() => void>();
  constructor(ctx: Context) {
    super(ctx, 'meetingAgendaUI');
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  snapshot = () => this.active;
  setActive(active: boolean) {
    this.active = active;
    for (const listener of this.listeners) listener();
  }
  assertActive() {
    if (!this.active) throw new Error('日程插件已停用。');
  }
}
export async function createMeetingAgendaUI() {
  const ctx = new Context();
  const registry = new AgendaUIRegistry(ctx);
  const fiber = ctx.plugin({
    name: 'keeco-meeting-agenda-ui',
    inject: ['meetingAgendaUI'],
    apply(owner: Context) {
      owner.effect(() => {
        registry.setActive(true);
        return () => registry.setActive(false);
      });
    }
  });
  await fiber;
  return { version: '0.1.0', registry, dispose: () => fiber.dispose() };
}
function useAgendaUnavailable() {
  const { user } = useAuth();
  return user?.unavailableFeatures?.includes('meetingAgenda') === true;
}

export function hasPendingAgendaRecording(subjectId: string, sessionId: string) {
  return Boolean(peekAgendaRecording(subjectId, sessionId));
}

function useStartAgendaRecording() {
  const { user } = useAuth();
  const navigate = useNavigate();
  return (sessionId: string, request: AgendaRecordingRequest) => {
    if (!authSubjectId(user)) throw new Error('请重新打开日程。');
    queueAgendaRecording(authSubjectId(user)!, sessionId, request);
    void navigate(`/session/${encodeURIComponent(sessionId)}?meeting=1&agenda=1`);
  };
}
let runtime: ReturnType<typeof createMeetingAgendaUI> | undefined;
const HomeCard = lazy(async () => {
  const owner = await (runtime ??= createMeetingAgendaUI());
  const { AgendaEventCard } = await import('./card');
  return {
    default: function BoundCard(props: AgendaEventCardProps) {
      const active = useSyncExternalStore(owner.registry.subscribe, owner.registry.snapshot);
      const startRecording = useStartAgendaRecording();
      return (
        <AgendaEventCard
          {...props}
          onRecord={props.meetingSession ? startRecording : undefined}
          busy={props.busy || !active}
          assertActive={() => owner.registry.assertActive()}
        />
      );
    }
  };
});
export function MeetingAgendaCard(props: AgendaEventCardProps) {
  const unavailable = useAgendaUnavailable();
  if (unavailable) return null;
  return (
    <AgendaBoundary>
      <Suspense fallback={<ContentState busy title={'正在加载日程…'} />}>
        <HomeCard {...props} />
      </Suspense>
    </AgendaBoundary>
  );
}
type HomeInvitationProps = { open: boolean; onClose: () => void; onSaved: () => void };
const HomeInvitation = lazy(async () => {
  const owner = await (runtime ??= createMeetingAgendaUI());
  const { InvitationDialog } = await import('./invitation');
  return {
    default: function BoundInvitation(props: HomeInvitationProps) {
      return <InvitationDialog {...props} assertActive={() => owner.registry.assertActive()} />;
    }
  };
});
export function MeetingAgendaInvitation(props: HomeInvitationProps) {
  const unavailable = useAgendaUnavailable();
  if (unavailable) return null;
  return (
    <AgendaBoundary>
      <Suspense fallback={<ContentState busy title={'正在加载日程…'} />}>
        <HomeInvitation {...props} />
      </Suspense>
    </AgendaBoundary>
  );
}
const Page = lazy(async () => {
  const owner = await (runtime ??= createMeetingAgendaUI());
  const { default: AgendaPage } = await import('./page');
  return {
    default: function BoundPage({ tabParam }: { tabParam?: 'agendaTab' }) {
      const active = useSyncExternalStore(owner.registry.subscribe, owner.registry.snapshot);
      const { user } = useAuth();
      const navigate = useNavigate();
      const startRecording = useStartAgendaRecording();
      if (!active)
        return (
          <StatusNotice as="p" tone="warning" role="status">
            日程插件已停用。
          </StatusNotice>
        );
      if (!authSubjectId(user)) return <ContentState busy title={'正在读取…'} />;
      return (
        <AgendaPage
          embedded
          tabParam={tabParam}
          onRecord={startRecording}
          key={authSubjectId(user)!}
          assertActive={() => owner.registry.assertActive()}
          onOpenSession={(id) => {
            void navigate(`/session/${encodeURIComponent(id)}?meeting=1&agenda=1`);
          }}
        />
      );
    }
  };
});
class AgendaBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <StatusNotice as="p" tone="error" role="alert">
        日程插件加载失败。<Link to="/session">返回会话</Link>
      </StatusNotice>
    ) : (
      this.props.children
    );
  }
}
/** The host mounts the plugin's surface, never implements its page or meeting cards. */
export function MeetingAgendaProjectSurface() {
  const unavailable = useAgendaUnavailable();
  if (unavailable) return null;
  return (
    <AgendaBoundary>
      <Suspense fallback={<ContentState busy title={'正在加载日程…'} />}>
        <Page tabParam="agendaTab" />
      </Suspense>
    </AgendaBoundary>
  );
}
/** Entry point only: project identity is allocated and authorized by the native service. */
export function MeetingAgendaSurface() {
  const mobile = useMobileForm();
  const { user } = useAuth();
  const unavailable = useAgendaUnavailable();
  const search = new URLSearchParams(useLocation().search);
  const subject = authSubjectId(user);
  const [entry, setEntry] = useState<{ subject: string; projectId: string | null }>();
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!subject || unavailable) return;
    let current = true;
    void (async () => {
      const owner = await (runtime ??= createMeetingAgendaUI());
      owner.registry.assertActive();
      const capability = await apiGet<{ meetingSession: boolean }>(
        '/api/v1/meeting-agenda/capability'
      );
      if (!current) return;
      if (mobile || capability.meetingSession === false) {
        if (current) setEntry({ subject, projectId: null });
        return;
      }
      const result = await apiCommand<{ projectId: string }>('/api/v1/meeting-agenda', {
        action: 'open-project'
      });
      if (!current) return;
      owner.registry.assertActive();
      window.dispatchEvent(new Event('keeco-projects-changed'));
      setEntry({ subject, projectId: result.projectId });
    })().catch((cause) => {
      if (current) setError(cause instanceof Error ? cause.message : '无法打开日程。');
    });
    return () => {
      current = false;
    };
  }, [subject, attempt, unavailable, mobile]);
  if (unavailable)
    return (
      <StatusNotice as="p" tone="warning" role="status">
        当前设备不支持日程。
      </StatusNotice>
    );
  if (entry && entry.subject === subject && entry.projectId) {
    const target = new URLSearchParams({ project: entry.projectId });
    const event = search.get('event') || search.get('agendaEvent');
    if (event) target.set('agendaEvent', event);
    for (const key of ['day', 'week', 'span', 'calendar', 'create']) {
      const value = search.get(key);
      if (value) target.set(key, value);
    }
    if (search.get('tab') === 'sources') target.set('tab', 'sources');
    return <Navigate to={'/session?' + target.toString()} replace />;
  }
  if (entry && entry.subject === subject)
    return (
      <AgendaBoundary>
        <Suspense fallback={<ContentState busy title={'正在加载日程…'} />}>
          <Page />
        </Suspense>
      </AgendaBoundary>
    );
  return error ? (
    <StatusNotice as="div" tone="error" role="alert">
      {error}
      <Link to="/market/plugins?plugin=%40keeco%2Fplugins%2Fagenda">插件目录</Link>
      <Button
        onClick={() => {
          setError('');
          setAttempt((value) => value + 1);
        }}
      >
        重试
      </Button>
    </StatusNotice>
  ) : (
    <ContentState busy title={'正在打开日程…'} />
  );
}

/** The plugin chooses its project contribution by authoritative ID, never by display name. */
export function useMeetingAgendaProject(projectId: string | null, subjectId?: string) {
  const unavailable = useAgendaUnavailable() || hostCapability('mobileRuntime');
  const [binding, setBinding] = useState<{ subjectId: string; projectId: string }>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const changed = () => setRevision((value) => value + 1);
    window.addEventListener('keeco-projects-changed', changed);
    return () => window.removeEventListener('keeco-projects-changed', changed);
  }, []);
  useEffect(() => {
    if (!projectId || !subjectId || unavailable) return;
    let current = true;
    void apiGet<{ projectId: string | null }>('/api/v1/meeting-agenda/project')
      .then((result) => {
        if (current)
          setBinding(result.projectId ? { subjectId, projectId: result.projectId } : undefined);
      })
      .catch(() => {
        if (current) setBinding(undefined);
      });
    return () => {
      current = false;
    };
  }, [projectId, subjectId, revision, unavailable]);
  return !unavailable && binding?.subjectId === subjectId && binding?.projectId === projectId
    ? { key: 'agenda', label: '日程', content: <MeetingAgendaProjectSurface /> }
    : undefined;
}
const Handoff = lazy(async () => {
  const owner = await (runtime ??= createMeetingAgendaUI());
  const { default: View } = await import('./handoff');
  return {
    default: function BoundHandoff(props: Omit<AgendaHandoffProps, 'assertActive'>) {
      const active = useSyncExternalStore(owner.registry.subscribe, owner.registry.snapshot);
      if (!active) return null;
      return <View {...props} assertActive={() => owner.registry.assertActive()} />;
    }
  };
});
export function MeetingAgendaHandoff(props: Omit<AgendaHandoffProps, 'assertActive'>) {
  const unavailable = useAgendaUnavailable();
  if (unavailable) return null;
  return (
    <AgendaBoundary>
      <Suspense fallback={null}>
        <Handoff key={`${props.subjectId}:${props.sessionId}`} {...props} />
      </Suspense>
    </AgendaBoundary>
  );
}
export function MeetingAgendaNavigation() {
  const { user } = useAuth();
  const unavailable = useAgendaUnavailable();
  const subjectId = authSubjectId(user);
  const [availableFor, setAvailableFor] = useState<string>();
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const changed = () => setRevision((value) => value + 1);
    window.addEventListener('keeco-projects-changed', changed);
    return () => window.removeEventListener('keeco-projects-changed', changed);
  }, []);
  useEffect(() => {
    if (!subjectId || unavailable) return;
    let active = true;
    void Promise.all([
      apiGet<{ available: boolean }>('/api/v1/meeting-agenda/capability'),
      hostCapability('mobileRuntime')
        ? null
        : apiGet<{ projectId: string | null }>('/api/v1/meeting-agenda/project')
    ])
      .then(([result, binding]) => {
        if (active)
          setAvailableFor(result.available && !binding?.projectId ? subjectId : undefined);
      })
      .catch(() => {
        if (active) setAvailableFor(undefined);
      });
    return () => {
      active = false;
    };
  }, [subjectId, revision, unavailable]);
  if (unavailable || !subjectId || availableFor !== subjectId) return null;
  return (
    <SidebarLink kind="shortcut" to="/session/agenda">
      <CalendarClock size={15} aria-hidden />
      日程
    </SidebarLink>
  );
}

if (import.meta.hot)
  import.meta.hot.dispose(() => {
    void runtime?.then((owner) => owner.dispose()).catch(() => {});
    runtime = undefined;
  });

const HomeCalendarConnection = lazy(async () => {
  const owner = await (runtime ??= createMeetingAgendaUI());
  const { CalendarConnectionDialog } = await import('./calendar-connection');
  return {
    default: function BoundCalendarConnection(props: {
      open: boolean;
      onClose: () => void;
      onConnected: () => Promise<void>;
    }) {
      return (
        <CalendarConnectionDialog {...props} assertActive={() => owner.registry.assertActive()} />
      );
    }
  };
});
export function MeetingAgendaConnection(props: {
  open: boolean;
  onClose: () => void;
  onConnected: () => Promise<void>;
}) {
  const unavailable = useAgendaUnavailable();
  if (unavailable)
    return (
      <StatusNotice as="p" tone="warning" role="alert">
        日程插件已停用。
      </StatusNotice>
    );
  return (
    <AgendaBoundary>
      <Suspense fallback={<ContentState busy title={'正在读取日历来源…'} />}>
        <HomeCalendarConnection {...props} />
      </Suspense>
    </AgendaBoundary>
  );
}
