import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from 'react';
import { Bot, Video, Volume2 } from 'lucide-react';
import type { BrowserPageTab } from '@keeco/contracts/interaction';
import { interactionsApi } from '@keeco/shared/api/interactions';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { SidebarIconButton, SidebarLink } from '@keeco/components/advanced/SidebarNavigation';
import { Popover } from '@keeco/components/basic';
import { createInteractionPoll } from './interactionPolling';
import { getSessionDetail } from './sessionApi';
import { sessionTitle } from './sessionTitle';
import type { SessionSummary } from './types';
import './BrowserActivityIndicator.css';

interface Location {
  resourceId: string;
  page: BrowserPageTab;
  session?: SessionSummary;
}
const Context = createContext<readonly Location[]>([]);

const pagesChanged = new EventTarget();
export function notifyBrowserPagesChanged() {
  pagesChanged.notify();
}

/** One owner-authorized poll for the whole sidebar, independent of mounted tabs. */
export function BrowserActivityProvider({
  enabled,
  children
}: {
  enabled: boolean;
  children: ReactNode;
}) {
  const [locations, setLocations] = useState<readonly Location[]>([]);
  useLayoutEffect(() => {
    if (!enabled) {
      setLocations([]);
      return;
    }
    const sessions = new Map<string, { value: SessionSummary; at: number }>();
    let published = '[]';
    const poll = createInteractionPoll([2_000, 2_000, 5_000, 15_000], async (signal) => {
      const { resources } = await interactionsApi
        .browserActivity(signal)
        .catch(() => ({ resources: [] }));
      if (signal.aborted) return false;
      const ids = new Set(resources.flatMap((resource) => resource.sessionIds));
      for (const id of sessions.keys()) if (!ids.has(id)) sessions.delete(id);
      await Promise.all(
        [...ids].map(async (id) => {
          const cached = sessions.get(id);
          if (cached && Date.now() - cached.at < 30_000) return;
          try {
            const { session } = await getSessionDetail(id, signal);
            if (!signal.aborted) sessions.set(id, { value: session, at: Date.now() });
          } catch {
            sessions.delete(id);
          }
        })
      );
      if (signal.aborted) return false;
      const next = resources.flatMap((resource) =>
        !resource.sessionIds.length
          ? resource.pages.map((page) => ({ resourceId: resource.resourceId, page }))
          : resource.sessionIds.flatMap((id) => {
              const session = sessions.get(id)?.value;
              return session
                ? resource.pages.map((page) => ({
                    resourceId: resource.resourceId,
                    page,
                    session
                  }))
                : [];
            })
      );
      // Stable context avoids re-rendering every sidebar row on a playback tick.
      const canonical = JSON.stringify(next);
      if (canonical !== published) {
        published = canonical;
        setLocations(next);
      }
      return next.length > 0;
    });
    pagesChanged.addEventListener('change', poll.wake);
    return () => {
      pagesChanged.removeEventListener('change', poll.wake);
      poll.dispose();
    };
  }, [enabled]);
  useIdlePoll({
    enabled,
    intervalMs: ACTIVE_INTERVAL_MS,
    idleIntervalsMs: [ACTIVE_INTERVAL_MS, ...IDLE_INTERVAL_MS],
    errorIntervalsMs: [ACTIVE_INTERVAL_MS, IDLE_INTERVAL_MS[0]],
    shouldRetryError: () => true,
    signal: pagesChanged,
    wakeOnOnline: false,
    onError: () => {
      if (publishedRef.current !== '[]') {
        publishedRef.current = '[]';
        setLocations([]);
      }
    },
    poll: async ({ signal }) => {
      const sessions = sessionsRef.current;
      const { resources } = await interactionsApi.browserActivity(signal);
      const ids = new Set(resources.flatMap((resource) => resource.sessionIds));
      for (const id of sessions.keys()) if (!ids.has(id)) sessions.delete(id);
      await Promise.all(
        [...ids].map(async (id) => {
          if (Date.now() - (sessions.get(id)?.at ?? 0) < 30000) return;
          try {
            const { session } = await getSessionDetail(id, signal);
            sessions.set(id, { value: session, at: Date.now() });
          } catch {
            sessions.delete(id);
          }
        })
      );
      if (signal.aborted) return 'idle';
      // Poll responses always carry fresh object identities. Publish only
      // real changes so an idle tick does not re-render every session row
      // through the context.
      const next = resources.flatMap((resource) =>
        !resource.sessionIds.length
          ? resource.pages.map((page) => ({ resourceId: resource.resourceId, page }))
          : resource.sessionIds.flatMap((id) => {
              const session = sessions.get(id)?.value;
              return session
                ? resource.pages.map((page) => ({
                    resourceId: resource.resourceId,
                    page,
                    session
                  }))
                : [];
            })
      );
      const canonical = JSON.stringify(next);
      if (canonical !== publishedRef.current) {
        publishedRef.current = canonical;
        setLocations(next);
      }
      return resources.length ? 'active' : 'idle';
    }
  });
  return <Context.Provider value={enabled ? locations : []}>{children}</Context.Provider>;
}

/** The locator list shared across the sidebar; changes only on real activity. */
export function useBrowserActivityLocations() {
  return useContext(Context);
}

function status(page: BrowserPageTab) {
  return [
    page.media?.audio && interfaceCopy('音频播放中'),
    page.media?.video && interfaceCopy('视频播放中'),
    page.activity && interfaceCopy('智能体正在操作网页')
  ]
    .filter(Boolean)
    .join(' · ');
}

export function browserActivityHref(location: Location) {
  const query = new URLSearchParams({ browserResource: location.resourceId });
  if (location.page.target) query.set('browserPage', location.page.target.observationId);
  return `${location.session ? '/session/' + encodeURIComponent(location.session.id) : '/session'}?${query}`;
}

export function BrowserActivityIndicator({
  sessionId,
  projectIds
}: {
  sessionId?: string;
  projectIds?: readonly string[];
}) {
  useInterfaceLanguage();
  const [open, setOpen] = useState(false);
  const all = useBrowserActivityLocations();
  const locations = [
    ...new Map(
      all
        .filter(
          (entry) =>
            (!sessionId || entry.session?.id === sessionId) &&
            (!projectIds ||
              (entry.session?.projectId && projectIds.includes(entry.session.projectId)))
        )
        .map((entry) => [entry.resourceId + ':' + entry.page.targetRef, entry])
    ).values()
  ];
  if (!locations.length) return null;
  const Icon = locations.some((entry) => entry.page.media?.audio)
    ? Volume2
    : locations.some((entry) => entry.page.media?.video)
      ? Video
      : Bot;
  const title = locations
    .map(
      (entry) =>
        `${status(entry.page)} · ${entry.page.title || entry.page.url} · ${entry.session ? sessionTitle(entry.session) : interfaceCopy('未发送的会话')}`
    )
    .join('\n');
  const label =
    locations.length === 1 ? title : interfaceCopy('后台网页（{{v0}}）', { v0: locations.length });
  if (locations.length === 1)
    return (
      <SidebarLink
        kind="icon"
        className="sess-browser-activity"
        to={browserActivityHref(locations[0])}
        aria-label={label}
        title={title}
      >
        <Icon size={14} aria-hidden />
      </SidebarLink>
    );
  return (
    <Popover
      trigger="click"
      open={open}
      onOpenChange={setOpen}
      content={
        <div className="sess-browser-activity-menu">
          {locations.map((entry) => (
            <SidebarLink
              key={entry.resourceId + ':' + entry.page.targetRef}
              kind="menu"
              to={browserActivityHref(entry)}
              onClick={() => setOpen(false)}
            >
              <span>
                <strong>{entry.page.title || entry.page.url}</strong>
                <small>
                  {status(entry.page)} ·{' '}
                  {entry.session ? sessionTitle(entry.session) : interfaceCopy('未发送的会话')}
                </small>
                <small>{entry.page.url}</small>
              </span>
            </SidebarLink>
          ))}
        </div>
      }
    >
      <SidebarIconButton
        className="sess-browser-activity"
        aria-label={label}
        aria-expanded={open}
        title={title}
      >
        <Icon size={14} aria-hidden />
      </SidebarIconButton>
    </Popover>
  );
}

/** The locator is a sibling link, never an interactive child of the session link. */
export function BrowserActivityRow({
  sessionId,
  children
}: {
  sessionId: string;
  children: ReactNode;
}) {
  const locations = useBrowserActivityLocations();
  if (!locations.some((entry) => entry.session?.id === sessionId)) return children;
  return (
    <div className="sess-browser-activity-row">
      {children}
      <BrowserActivityIndicator sessionId={sessionId} />
    </div>
  );
}
