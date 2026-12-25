import { createContext, useContext, type ReactNode } from 'react';
import { useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import type { SessionNavigationContext, SessionHomeNavigation } from '../plugins/sessionNavigation';
import type { ActiveSessionActivity } from './SessionActivityIndicator';
import type { SessionSummary } from './types';

export interface SessionLayoutContext extends SessionNavigationContext {
  recentHistory?: {
    sessions: SessionSummary[];
    activeSession?: SessionSummary | undefined;
    home?: SessionHomeNavigation & {
      href?: string;
      scrollTop?: { current: number };
      hasMore: boolean;
      loadMore?: () => void;
      moreFailed?: boolean;
      retry: () => void;
    };
    loading: boolean;
    error?: string | undefined;
  };
  reportHomeDraft?: (hasDraft: boolean) => void;
  requestNewSession?: () => void;
  railDevicePicker?: ReactNode;
  mobileDeviceHistory?: ReactNode;
  reportWorkspaceOpen?: (open: boolean) => void;
  toggleHistory: () => void;
  beforeNavigate?: () => boolean;
  historyOpen: boolean;
  historyPending?: boolean;
  historyPanelId: string;
  refreshHistory: () => void;
  setDraftNavigationGuard?: (guard: (() => boolean) | undefined) => void;
  reportActiveSession?: (session: ActiveSessionActivity | null) => void;
  /** The mounted session's activity, for the sidebar's active project row. */
  activeSession?: ActiveSessionActivity | null;
  /** True when the host rail owns the sidebar (unified workspace): the
      conversation header's own navigation toggle would be a no-op there. */
  navigationOwned?: boolean;
}

export const SharedSessionLayout = createContext<SessionLayoutContext | undefined>(undefined);

export function useSharedSessionLayout() {
  useInterfaceLanguage();
  return useContext(SharedSessionLayout);
}
