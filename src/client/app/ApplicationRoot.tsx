import { lazy } from 'react';
import { McpManagementContentContext } from '@keeco/shared/pluginUI/catalogManagement';
import { FileBytesPreviewContext } from '@keeco/shared/pluginUI/filePreviews';
import { fileBytesPreviewFor } from './plugins/filePreviews';
import App from './App';
import { ClientUpdateProvider } from './components/ClientUpdates';
import { WorkspaceChromeProvider } from './plugins/WorkspaceChromeProvider';
import { SessionDirectoryProvider } from './plugins/SessionDirectoryProvider';
import { ApplicationUIProvider } from './plugins/runtime';
import './plugins/permissionSlots';

const McpManagementContent = lazy(() => import('./pages/McpManagementContent'));

export default function ApplicationRoot() {
  return (
    <ApplicationUIProvider synchronize>
      <FileBytesPreviewContext.Provider value={fileBytesPreviewFor}>
        <McpManagementContentContext.Provider value={McpManagementContent}>
          <SessionDirectoryProvider>
            <WorkspaceChromeProvider>
              <ClientUpdateProvider>
                <App />
              </ClientUpdateProvider>
            </WorkspaceChromeProvider>
          </SessionDirectoryProvider>
        </McpManagementContentContext.Provider>
      </FileBytesPreviewContext.Provider>
    </ApplicationUIProvider>
  );
}
