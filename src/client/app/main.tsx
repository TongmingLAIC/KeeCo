import 'reflect-metadata';
import { Suspense, type ReactNode } from 'react';
import ReactDOM from 'react-dom/client';
import { setupI18n } from '@keeco/shared/domain/i18n';
import { ColdStartupScreen, prepareStartup, StartupFailure, StartupScreen } from './StartupScreen';
import { isDesktopHome } from '@keeco/shared/menu/homeDevice';
import { desktopHomeRoute, desktopWorkspaceRoute } from './session/preloadSessionRoute';

const banner = prepareStartup(setupI18n().language);
const client = import('./ClientApplication');
const routes = import('./routes').then(
  ({ router }) => router,
  () => null
);
// Start the matched modules while the router and providers are loading.
if (isDesktopHome(window.location)) {
  void import('./ApplicationRoot').catch(() => {});
  desktopWorkspaceRoute.warm();
  desktopHomeRoute.warm();
}

function report(error: unknown, source: 'root' | 'react_recoverable') {
  void client
    .then(({ reportFrontendError }) => reportFrontendError(error, source, 'app'))
    .catch(() => {});
}

const root = ReactDOM.createRoot(document.getElementById('root')!, {
  onUncaughtError: (error) => report(error, 'root'),
  onRecoverableError: (error) => report(error, 'react_recoverable')
});

function render(content: ReactNode) {
  root.render(
    // The workflow editor still double-registers services under React StrictMode.
    // Re-enable StrictMode after that upstream lifecycle issue is resolved.
    <ColdStartupScreen banner={banner}>
      <Suspense fallback={<StartupScreen />}>{content}</Suspense>
    </ColdStartupScreen>
  );
}

// Keep the providers mounted while authentication and route loading overlap.
render(<StartupScreen />);
void client.then(
  ({ default: ClientApplication }) => {
    render(<ClientApplication />);
    void routes.then((router) =>
      render(router ? <ClientApplication router={router} /> : <StartupFailure />)
    );
  },
  () => render(<StartupFailure />)
);
