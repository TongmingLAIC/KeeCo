import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import SessionTimeline from '../../src/client/app/session/SessionTimeline';
import { SessionConversationPane } from '../../src/client/app/session/SessionConversationPane';
import { useSessionView } from '../../src/client/app/session/useSessionView';
import { useMobileForm } from '../../src/client/shared/hooks/useMobileForm';
import { AuthContext, type AuthContextValue } from '../../src/client/shared/auth/AuthContext';
import { setupI18n } from '../../src/client/shared/i18n';
import '../../src/client/components/basic/foundations.css';
import '../../src/client/app/session/session.css';

const actor: AuthContextValue = {
  user: { id: 'fixture-owner', tenantId: 'fixture-tenant', name: '', email: '', roles: [] },
  status: 'authenticated',
  login: async () => {
    throw new Error('no login in the history fixture');
  },
  activateLogin: async () => {
    throw new Error('no login in the history fixture');
  },
  completeExternalLogin: async () => undefined,
  refreshUser: async () => null,
  logout: () => undefined
};

function History() {
  const session = useSessionView('history');
  const mobile = useMobileForm();
  return (
    <div className="sess-root" style={{ height: '100vh' }}>
      <SessionConversationPane desktop={false} onMobileActions={mobile ? () => {} : undefined}>
        <SessionTimeline
          state={session.state}
          draft={false}
          hasOlder={session.hasOlder}
          loadingOlder={session.loadingOlder}
          olderHistoryFailed={session.olderHistoryFailed}
          onLoadOlder={session.loadOlder}
          onSurfaceApplied={session.refresh}
        />
      </SessionConversationPane>
    </div>
  );
}

setupI18n('zh-CN');
createRoot(document.getElementById('root')!).render(
  <AuthContext.Provider value={actor}>
    <MemoryRouter initialEntries={['/session/history']}>
      <History />
    </MemoryRouter>
  </AuthContext.Provider>
);
