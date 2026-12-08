import { lazy } from 'react';
import { McpManagementContentContext } from '@keeco/shared/pluginUI/catalogManagement';
import { OfficePreviewContext } from '@keeco/shared/pluginUI/officePreview';
import App from './App';
import { ApplicationUIProvider } from './plugins/runtime';
import './plugins/permissionSlots';

// Authorized file bytes can be previewed before the document editing plugin is activated.
const OfficeBytesPreview = lazy(() =>
  import('@keeco/plugins/documents/client/OfficeBytesPreview').then((module) => ({
    default: module.OfficeBytesPreview
  }))
);
const McpManagementContent = lazy(() => import('./pages/McpManagementContent'));

export default function ApplicationRoot() {
  return (
    <ApplicationUIProvider synchronize>
      <OfficePreviewContext.Provider value={OfficeBytesPreview}>
        <McpManagementContentContext.Provider value={McpManagementContent}>
          <App />
        </McpManagementContentContext.Provider>
      </OfficePreviewContext.Provider>
    </ApplicationUIProvider>
  );
}
