import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import {
  SidebarDirectory,
  SidebarLink,
  SidebarNavigation,
  SidebarRow
} from '../../src/client/components/advanced/SidebarNavigation';
import { PickerTrigger } from '../../src/client/components/basic/PickerPopover';
import { NativeAgentBadge } from '../../src/client/components/advanced/NativeAgentBadge';
import { SessionHistoryLabel } from '../../src/client/app/session/SessionHistoryLabel';
import '../../src/client/components/basic/foundations.css';
import '../../src/client/app/session/session.css';
import '@keeco/plugins/projects/client/session/projects.css';
import '../../src/client/app/workspace/MobileNavigation.css';
import '../../src/client/app/workspace/UnifiedWorkspace.css';

function HistoryRow({ nested = false }: { nested?: boolean }) {
  return (
    <SidebarRow className="sess-history-row">
      <SidebarLink nested={nested} to="/session/test" className="sess-history-entry">
        <NativeAgentBadge iconOnly fallback="keeco" source={undefined} />
        <SessionHistoryLabel session={{ title: '测试会话标题用于检查徽标与文字间距' }} />
      </SidebarLink>
    </SidebarRow>
  );
}

createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <div className="unified-workspace sess-root">
      <SidebarNavigation compact className="sess-history sess-history-column">
        <div className="sess-history-content">
          <div className="sess-history-tools">
            <SidebarLink kind="create" to="/" className="sess-new-session">
              新会话
            </SidebarLink>
          </div>
          <SidebarDirectory density="compact" className="sess-history-scroll">
            <div className="sess-project-tree-item">
              <div className="sess-project-children">
                <HistoryRow nested />
              </div>
            </div>
            <div className="sess-history-list">
              <HistoryRow />
            </div>
          </SidebarDirectory>
          <div className="session-device-picker">
            <PickerTrigger className="session-device-trigger">本机</PickerTrigger>
          </div>
        </div>
      </SidebarNavigation>
    </div>
  </MemoryRouter>
);
