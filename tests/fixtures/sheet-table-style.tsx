import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { OfficeSheetEditor } from '../../packages/plugins/src/modules/office/client/OfficeStructuredEditors';
import type { OfficeSession } from '../../packages/plugins/src/modules/office/client/useOfficeSession';
import type { OfficeDocument } from '../../src/client/shared/api/types/office';
import { setupI18n } from '../../src/client/shared/i18n';

setupI18n('zh-CN');

function Fixture() {
  const [document, setDocument] = useState<OfficeDocument>();
  Object.assign(window, { loadSheet: setDocument });
  const session = {
    document,
    capabilities: {
      formatCapabilities: [
        { format: 'xlsx', commands: ['setTable', 'setTableStyle', 'removeTable'] }
      ]
    },
    staged: {},
    values: {},
    busy: '',
    dirty: false,
    stage() {},
    run: async (_operation: string, input: { commands: unknown[] }) =>
      (window as unknown as { applySheet: (commands: unknown[]) => Promise<boolean> }).applySheet(
        input.commands
      )
  } as unknown as OfficeSession;
  return <OfficeSheetEditor session={session} onSelection={() => {}} />;
}
createRoot(document.getElementById('root')!).render(<Fixture />);
