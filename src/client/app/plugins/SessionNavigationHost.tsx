import { useContext, type ComponentType } from 'react';
import {
  SessionNavigationContext,
  type SessionNavigationHost
} from '@keeco/shared/pluginUI/sessionNavigation';
import { sessionDirectory } from './SessionDirectoryProvider';
import { SessionActivityIndicators, SessionActivityRow } from './sessionActivity';
import { SessionHistoryLabel } from '../session/SessionHistoryLabel';
import { SidebarLoading, SidebarLoadingScope } from '../session/SidebarLoading';
import {
  useProjectActivity,
  SessionActivityIndicator,
  ActivityIndicator,
  liveSessionActivity,
  useWaitingSessions,
  useSessionActivities
} from '../session/SessionActivityIndicator';
import {
  MobileSessionRow,
  MobileSessionListContext,
  mobilePinnedFirst
} from '../session/MobileSessionList';
import { useSharedSessionLayout } from '../session/SessionLayoutContext';
import { homeExcerpt } from '../desktop/homeOverviewData';
import { mobileSessionTitle } from '../desktop/mobileSessionTitle';

export const sessionNavigationHost: SessionNavigationHost = {
  directory: sessionDirectory,
  Indicators: SessionActivityIndicators,
  ActivityRow: SessionActivityRow,
  SidebarLoading,
  SidebarLoadingScope,
  ActivityIndicator,
  SessionActivityIndicator,
  SessionHistoryLabel,
  useGroupActivity: useProjectActivity,
  useActivity(id, run) {
    const waiting = useWaitingSessions();
    return (
      useSessionActivities().get(id)?.activity ??
      (waiting === undefined ? liveSessionActivity(run) : null)
    );
  },
  useLayout: useSharedSessionLayout,
  useSelection: () => useContext(MobileSessionListContext),
  MobileSessionRow: (props) => <MobileSessionRow {...props} />,
  pinnedFirst: (rows, ids) => mobilePinnedFirst(rows, ids),
  title: mobileSessionTitle,
  excerpt: homeExcerpt
};

export function withNavigationHost<Props extends object>(View: ComponentType<Props>) {
  return function NavigationView(props: Props) {
    return (
      <SessionNavigationContext.Provider value={sessionNavigationHost}>
        <View {...props} />
      </SessionNavigationContext.Provider>
    );
  };
}
