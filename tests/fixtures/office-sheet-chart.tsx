import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { OfficeDocument } from '../../src/client/shared/api/types/office';
import { setupI18n } from '../../src/client/shared/i18n';
import { OfficeSheetEditor } from '../../packages/plugins/src/modules/office/client/OfficeStructuredEditors';
import type { OfficeSession } from '../../packages/plugins/src/modules/office/client/useOfficeSession';
import { OfficeViewActive } from '../../packages/plugins/src/modules/office/client/officeViewState';

void setupI18n('zh-CN');

function OfficeSheetChartFixture() {
  const [sheetDocument, setDocument] = useState<OfficeDocument>(
    (window as unknown as { sheetDocument: OfficeDocument }).sheetDocument
  );
  const session = {
    document: sheetDocument,
    capabilities: {
      formatCapabilities: [
        {
          format: 'xlsx',
          commands: location.search.includes('readonly')
            ? ['insertChart']
            : ['insertChart', 'moveChart', 'deleteChart']
        }
      ]
    },
    busy: '',
    conflict: false,
    uncertain: false,
    awaitingRefresh: false,
    dirty: false,
    staged: {},
    values: {},
    stage: () => {},
    run: async (_operation: string, extra: { commands?: Array<Record<string, unknown>> }) => {
      const response = await fetch('/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(extra)
      });
      if (!response.ok) return false;
      setDocument(await response.json());
      return true;
    }
  } as unknown as OfficeSession;

  return (
    <OfficeViewActive.Provider value={true}>
      <OfficeSheetEditor session={session} onSelection={() => {}} />
    </OfficeViewActive.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<OfficeSheetChartFixture />);
