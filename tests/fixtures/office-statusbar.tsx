import {
  OfficeReferenceSettings,
  OfficeReferenceSettingsProvider,
  useOfficeReferenceSettings
} from '../../packages/plugins/src/modules/office/client/OfficeReferenceSettings';
import { useRetainedPortal } from '../../src/client/shared/hooks/useRetainedPortal';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/client/components/basic';
import { ConfigProvider, theme } from 'antd';
import {
  applyTypographyToDocument,
  defaultAppearanceFontId,
  defaultAppearanceFontSizeLevel,
  resolveAppearanceFontStack
} from '../../src/client/shared/appearanceTypography';
import { setupI18n } from '../../src/client/shared/i18n';
import { OfficeDocumentEditor } from '../../packages/plugins/src/modules/office/client/OfficeDocumentEditor';

applyTypographyToDocument(defaultAppearanceFontId, defaultAppearanceFontSizeLevel);
void setupI18n('zh-CN');
function References() {
  useOfficeReferenceSettings({
    references: [
      {
        selection: {
          documentId: 'reference-doc',
          version: 1,
          digest: 'reference',
          format: 'docx',
          name: '报告.docx',
          label: '第一段',
          blockId: 'p1'
        },
        annotations: []
      }
    ],
    onFocus: () => {}
  });
  return <OfficeReferenceSettings documentId="reference-doc" />;
}

function RetainedDocumentTabs() {
  const retained = useRetainedPortal();
  return (
    <>
      <div className="workspace-tabs-slot" ref={retained.mount} />
      {retained.render(
        <aside className="sess-tabs">
          <div className="sess-tab-workspace">
            <div className="sess-tab-workspace-content">
              <div className="sess-tab-panel sess-tab-document">
                <div className="office-retained-document">
                  <OfficeDocumentEditor
                    documentId="statusbar-deck"
                    name={location.search.includes('xlsx') ? '状态栏.xlsx' : '状态栏.pptx'}
                    onRequestAgentEdit={() => {}}
                    docked
                    onClose={() => {}}
                  />
                </div>
              </div>
            </div>
          </div>
        </aside>
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <ConfigProvider
    theme={{
      algorithm: location.search.includes('dark') ? theme.darkAlgorithm : theme.defaultAlgorithm,
      token: { fontFamily: resolveAppearanceFontStack() },
      cssVar: true
    }}
  >
    <App>
      <div
        className={
          location.search.includes('session')
            ? 'sess-collaboration'
            : 'files-workbench files-workbench-with-navigation'
        }
        style={
          location.search.includes('session')
            ? { height: '100%', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 45%)' }
            : undefined
        }
      >
        <div
          className="files-workbench-content"
          style={location.search.includes('session') ? { display: 'contents' } : undefined}
        >
          {location.search.includes('references') ? (
            <OfficeReferenceSettingsProvider>
              <References />
            </OfficeReferenceSettingsProvider>
          ) : (
            <RetainedDocumentTabs />
          )}
        </div>
      </div>
    </App>
  </ConfigProvider>
);
