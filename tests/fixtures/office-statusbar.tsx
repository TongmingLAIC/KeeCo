import { useRetainedPortal } from '../../src/client/shared/hooks/useRetainedPortal';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/client/components/basic';
import { setupI18n } from '../../src/client/shared/i18n';
import { OfficeDocumentEditor } from '../../packages/plugins/src/modules/office/client/OfficeDocumentEditor';

void setupI18n('zh-CN');

function RetainedDocumentTabs() {
  const retained = useRetainedPortal();
  return (
    <>
      <div className="workspace-tabs-slot" ref={retained.mount} />
      {retained.render(
        <aside className="sess-tabs">
          <div className="sess-tab-workspace">
            <div className="sess-tab-workspace-content">
              <div className="sess-tab-panel">
                <OfficeDocumentEditor
                  documentId="statusbar-deck"
                  name="状态栏.pptx"
                  docked
                  onClose={() => {}}
                />
              </div>
            </div>
          </div>
        </aside>
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <App>
    <div className="files-workbench files-workbench-with-navigation">
      <div className="files-workbench-content">
        <RetainedDocumentTabs />
      </div>
    </div>
  </App>
);
