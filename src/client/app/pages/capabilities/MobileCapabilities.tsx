import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Button, IconButton, ListItemButton } from '@keeco/components/basic';
import { useMobilePageChrome } from '@keeco/components/mobile/MobileShell';
import { MobileReturnHome } from '../../workspace/MobileReturnHome';
import { MobileTopBar } from '@keeco/components/mobile/MobileTopBar';
import type { AgendaSnapshot } from '@keeco/contracts';
import { useAgentCatalog } from '@keeco/plugins/agents/client/hooks/catalog';
import { groupAgendaOccurrences } from '@keeco/plugins/agenda/occurrences';
import { starmapPath } from '@keeco/plugins/starmap/client';
import { useHomeTodos } from '@keeco/plugins/todos/client/HomeTodos';
import { apiGet } from '@keeco/shared/api';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { useAuth } from '@keeco/shared/auth';
import { authSubjectId } from '@keeco/shared/auth/subject';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { androidPresentation } from '@keeco/shared/host/mobilePresentation';
import { useApplicationDownloads } from '@keeco/shared/host/useApplicationDownloads';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { interfaceLocale } from '@keeco/shared/interfaceLocale';
import { marketRootPath, marketPluginsPath } from '@keeco/shared/menu/marketRoutes';
import { feishuLogoUrl } from '@keeco/shared/assets/logos';
import sparkles from '@keeco/shared/assets/mobile/capabilities/catalog/sparkles.svg';
import agent from '@keeco/shared/assets/mobile/capabilities/catalog/agent.svg';
import plugin from '@keeco/shared/assets/mobile/capabilities/catalog/plugin.svg';
import skill from '@keeco/shared/assets/mobile/capabilities/catalog/skill.svg';
import mcp from '@keeco/shared/assets/mobile/capabilities/catalog/mcp.svg';
import workflow from '@keeco/shared/assets/mobile/capabilities/catalog/workflow.svg';
import model from '@keeco/shared/assets/mobile/capabilities/catalog/model.svg';
import creator from '@keeco/shared/assets/mobile/capabilities/catalog/creator.svg';
import installed from '@keeco/shared/assets/mobile/capabilities/catalog/installed.svg';
import meeting from '@keeco/shared/assets/mobile/capabilities/catalog/meeting.svg';
import todo from '@keeco/shared/assets/mobile/capabilities/catalog/todo.svg';
import agenda from '@keeco/shared/assets/mobile/capabilities/catalog/agenda.svg';
import modelSettings from '@keeco/shared/assets/mobile/capabilities/catalog/modelSettings.svg';
import contacts from '@keeco/shared/assets/mobile/capabilities/catalog/contacts.svg';
import starmap from '@keeco/shared/assets/mobile/capabilities/catalog/starmap.svg';
import voice from '@keeco/shared/assets/mobile/capabilities/catalog/voice.svg';
import next from '@keeco/shared/assets/mobile/chevronRight.svg';
import more from '@keeco/shared/assets/mobile/search/more.svg';
import search from '@keeco/shared/assets/mobile/searchHome.svg';
import { ApplicationDownloadDialog } from '../../workspace/WorkspaceApplicationMenu';
import { useMobileCapabilitySections } from '../../workspace/useMobileCapabilitySections';
import { MobileCapabilityBanner } from './MobileCapabilityBanner';
import { BottomSheet } from '@keeco/components/mobile/BottomSheet';
import { FeishuMobile } from '@keeco/plugins/feishu/client/catalogDetail';
import { MobileWebPluginSheet } from './MobileWebPluginSheet';
import './MobileCapabilities.css';

const marks = {
  agents: agent,
  plugins: plugin,
  skills: skill,
  mcp,
  workflows: workflow,
  models: model,
  creator
};
const settingsState = { settingsReturnTo: marketRootPath };

function Tool({
  icon,
  title,
  to,
  onClick,
  children
}: {
  icon: string;
  title: string;
  children: ReactNode;
} & ({ to: string; onClick?: never } | { to?: never; onClick: () => void })) {
  const content = (
    <>
      <span>
        <img alt="" src={icon} />
      </span>
      <span>
        <strong>{title}</strong>
        <small>{children}</small>
      </span>
      <img alt="" src={next} />
    </>
  );
  if (onClick)
    return (
      <ListItemButton
        variant="detail"
        className="mobile-capability-tool"
        aria-haspopup="dialog"
        onClick={onClick}
      >
        {content}
      </ListItemButton>
    );
  return (
    <Link
      className="mobile-capability-tool"
      to={to}
      state={
        to.startsWith('/settings/')
          ? settingsState
          : to.startsWith(marketPluginsPath) ||
              [applicationCatalog.todos.href, '/contacts', starmapPath].includes(to)
            ? { marketReturnTo: { pathname: marketRootPath } }
            : undefined
      }
    >
      {content}
    </Link>
  );
}

function AgendaPreview({ identity }: { identity: string }) {
  const calendar = useQuery({
    queryKey: ['home-dashboard', identity, 'agenda'],
    queryFn: ({ signal }) => apiGet<AgendaSnapshot>('/api/v1/meeting-agenda', { signal }),
    retry: false,
    staleTime: 30_000
  });
  const sources = new Set(
    calendar.data?.sources.filter((source) => source.enabled).map((source) => source.id)
  );
  const events = calendar.isSuccess
    ? groupAgendaOccurrences(calendar.data.events, calendar.data.sources)
    : [];
  const upcoming = events
    .map(({ event }) => event)
    .filter(
      (event) =>
        event.status === 'scheduled' &&
        !event.calendarMissing &&
        sources.has(event.sourceId) &&
        !event.allDay &&
        event.startsAt &&
        Date.parse(event.startsAt) >= Date.now()
    )
    .sort((a, b) => Date.parse(a.startsAt!) - Date.parse(b.startsAt!))[0];
  if (!upcoming?.startsAt) return copy('查看日程安排');
  const time = new Date(upcoming.startsAt).toLocaleString(interfaceLocale(), {
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit'
  });
  return time + '  ' + upcoming.title;
}

function MobileTools() {
  const { user } = useAuth();
  const identity = `${authSubjectId(user)}:${user?.tenantId}:${user?.id}`;
  const todos = useHomeTodos(identity, true);
  const remaining =
    todos.isSuccess && !todos.hasNextPage
      ? todos.data.pages
          .flatMap((page) => page.todos)
          .filter((item) => !item.completed && item.details?.status !== 'cancelled').length
      : 0;
  const defaults = useUserDefaultModel();
  const [panel, setPanel] = useState<'downloads' | 'feishu' | 'feishuSite'>();
  const downloads = useApplicationDownloads(panel === 'downloads');
  return (
    <>
      <header>
        <h2>{copy('常用工具')}</h2>
        <Link to="/settings/capabilities/plugins" state={settingsState}>
          {copy('管理插件')}
          <img alt="" src={more} />
        </Link>
      </header>
      <div className="mobile-capability-tools">
        <Tool icon={meeting} title={copy('会议记录')} to="/files/meetings">
          {copy('实时转写，整理纪要和待办')}
        </Tool>
        <Tool icon={todo} title={copy('我的待办')} to={applicationCatalog.todos.href}>
          {remaining ? copy('还有 {{count}} 件待办', { count: remaining }) : copy('查看和管理待办')}
        </Tool>
        {!user?.unavailableFeatures?.includes('meetingAgenda') && (
          <Tool icon={agenda} title={copy('我的日程')} to={applicationCatalog.agenda.href}>
            <AgendaPreview identity={identity} />
          </Tool>
        )}
        <Tool icon={modelSettings} title={copy('模型设置')} to="/settings/models">
          {defaults.data?.available && defaults.isSuccess
            ? (defaults.data.displayName ?? defaults.label)
            : defaults.label}
        </Tool>
      </div>
      <header>
        <h2>{copy('更多工具')}</h2>
        {hostCapability('applicationDownloads') && (
          <Button type="link" inline onClick={() => setPanel('downloads')}>
            {copy('应用程序')}
            <img alt="" src={more} />
          </Button>
        )}
      </header>
      <div className="mobile-capability-tools">
        <Tool icon={contacts} title={copy('我的联系人')} to="/contacts">
          {copy('管理常用联系人')}
        </Tool>
        <Tool icon={starmap} title={copy('KeeCo 链图')} to={starmapPath}>
          {copy('查看设备与智能体群')}
        </Tool>
        {hostCapability('keeApplication') && (
          <Tool icon={agent} title={applicationCatalog.kee.name} to={applicationCatalog.kee.href}>
            {applicationCatalog.kee.description}
          </Tool>
        )}
        {hostCapability('automationTasks') && (
          <Tool
            icon={workflow}
            title={applicationCatalog.automation.name}
            to={applicationCatalog.automation.href}
          >
            {applicationCatalog.automation.description}
          </Tool>
        )}
        {hostCapability('mobileRuntime') && (
          <Tool icon={feishuLogoUrl} title={copy('飞书')} onClick={() => setPanel('feishu')}>
            {copy('连接本机账号，在会话中查询日程、任务和协作内容')}
          </Tool>
        )}
        <Tool
          icon={voice}
          title={copy('友声')}
          to={marketPluginsPath + '?' + new URLSearchParams({ plugin: '@keeco/plugins/meeting' })}
        >
          {copy('实时倾听与会议回顾')}
        </Tool>
      </div>
      {panel === 'downloads' && (
        <ApplicationDownloadDialog catalog={downloads} onClose={() => setPanel(undefined)} />
      )}
      {panel === 'feishu' && (
        <BottomSheet
          open
          title={copy('飞书')}
          className="keeco-sheet-actions"
          onClose={() => setPanel(undefined)}
          footer={
            <Button type="link" block onClick={() => setPanel('feishuSite')}>
              {copy('飞书（网页版）')}
            </Button>
          }
        >
          <FeishuMobile key={identity} />
        </BottomSheet>
      )}
      {panel === 'feishuSite' && (
        <MobileWebPluginSheet
          title={copy('飞书')}
          packageKey="@keeco/plugins/feishu"
          onClose={() => setPanel(undefined)}
        />
      )}
    </>
  );
}

function AgentBanner() {
  const agents = useAgentCatalog(undefined, { retry: false });
  const native = hostCapability('mobileRuntime');
  const defaults = useUserDefaultModel({ enabled: native });
  const available = agents.isSuccess
    ? agents.data.filter((item) =>
        native
          ? item.executionAvailable && defaults.isSuccess && defaults.data.available
          : (item.tenantStatus ?? item.status) === 'enabled'
      )
    : [];
  const count = available.length;
  return (
    <MobileCapabilityBanner
      to={applicationCatalog.agents.href}
      icon={<img className="mobile-capability-sparkles" src={sparkles} alt="" />}
      title={count ? copy('{{count}} 个智能体可用', { count }) : copy('智能体中心')}
      meta={native ? copy('本机') : ''}
      description={
        !count
          ? copy('让助手接手重复工作')
          : native
            ? copy('整理周报、起草公告、核对资料')
            : available
                .slice(0, 3)
                .map((item) => item.name)
                .join(' · ')
      }
    />
  );
}

export function MobileCapabilities() {
  const sections = useMobileCapabilitySections();
  const parts = {
    title: (
      <span className="mobile-capabilities-title" data-android={androidPresentation() || undefined}>
        {copy('能力中心')}
      </span>
    ),
    actions: (
      <>
        <IconButton
          htmlType="button"
          label={copy('搜索能力')}
          icon={<img src={search} alt="" />}
          onClick={() =>
            window.dispatchEvent(new CustomEvent('keeco:open-search', { detail: 'capabilities' }))
          }
        />
        <MobileReturnHome />
      </>
    )
  };
  const { hoisted, chrome } = useMobilePageChrome(parts);
  return (
    <div className="mobile-capabilities">
      {hoisted ? chrome : <MobileTopBar {...parts} />}
      <section className="mobile-capability-home" aria-label={copy('能力中心')}>
        {sections.some((section) => section.key === 'agents') && <AgentBanner />}
        <nav className="mobile-capability-categories" aria-label={copy('能力分类')}>
          {Object.entries(marks).map(([key, icon]) => {
            const section = sections.find((item) => item.key === key);
            if (!section) return null;
            return (
              <Link key={key} to={`/market/${key}`}>
                <span>
                  <img src={icon} alt="" />
                </span>
                {copy(section.label)}
              </Link>
            );
          })}
          <Link
            to={marketPluginsPath + '?view=installed'}
            state={{ marketReturnTo: { pathname: marketRootPath } }}
          >
            <span>
              <img src={installed} alt="" />
            </span>
            {copy('已安装')}
          </Link>
        </nav>
        <MobileTools />
      </section>
    </div>
  );
}
