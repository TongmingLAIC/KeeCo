import { lazy } from 'react';
import { McpManagementContentContext } from '@keeco/shared/pluginUI/catalogManagement';
import { OfficePreviewContext } from '@keeco/shared/pluginUI/officePreview';
import { ApplicationUIProvider } from './plugins/runtime';
import 'reflect-metadata';
import ReactDOM from 'react-dom/client';
import { RouterProvider } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from './queryClient';
import '@keeco/components/basic/reset.css';
import '../admin/styles.css';
import './styles.css';
import { setClientApp } from '@keeco/shared/api/runtime';
import { AuthProvider } from '@keeco/components/advanced/auth/AuthProvider';
import { BrandingProvider } from '@keeco/shared/branding/provider';
import { setupI18n } from '@keeco/shared/domain/i18n';
import { initFrontendTelemetry, reportFrontendError } from '@keeco/shared/telemetry';
import { productMeasurements } from '@keeco/shared/telemetry/product';
import { router } from './routes';

// Authorized file bytes can be previewed before the document editing plugin is activated.
const OfficeBytesPreview = lazy(() =>
  import('@keeco/plugins/documents/client/OfficeBytesPreview').then((module) => ({
    default: module.OfficeBytesPreview
  }))
);

const McpManagementContent = lazy(() => import('./pages/McpManagementContent'));

setClientApp('app');
setupI18n();
initFrontendTelemetry('app');
productMeasurements.beginVisit();
function startApplication() {
  ReactDOM.createRoot(document.getElementById('root')!, {
    onUncaughtError: (error) => reportFrontendError(error, 'root', 'app'),
    onRecoverableError: (error) => reportFrontendError(error, 'react_recoverable', 'app')
  }).render(
    // The workflow editor still double-registers services under React StrictMode.
    // Re-enable StrictMode after that upstream lifecycle issue is resolved.
    <QueryClientProvider client={queryClient}>
      <BrandingProvider app="app">
        <AuthProvider>
          <ApplicationUIProvider synchronize>
            <OfficePreviewContext.Provider value={OfficeBytesPreview}>
              <McpManagementContentContext.Provider value={McpManagementContent}>
                <RouterProvider router={router} />
              </McpManagementContentContext.Provider>
            </OfficePreviewContext.Provider>
          </ApplicationUIProvider>
        </AuthProvider>
      </BrandingProvider>
    </QueryClientProvider>
  );
}
startApplication();
