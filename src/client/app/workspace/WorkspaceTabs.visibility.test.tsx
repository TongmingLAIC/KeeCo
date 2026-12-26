import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { DesktopWindowProvider } from '@keeco/components/advanced/DesktopWindowContext';
import { WorkspaceTabs } from './WorkspaceTabs';
import { WorkspaceTabVisibility } from './WorkspaceTabVisibility';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

it('portals the directory toolbar only while the tab is visible', () => {
  const titlebar = document.createElement('div');
  document.body.append(titlebar);
  const directoryTab = {
    title: '资料',
    tabId: 'directory-tab',
    panelId: 'directory-panel',
    toolbar: <span>目录工具栏</span>
  };
  const tree = (visible: boolean) => (
    <DesktopWindowProvider
      value={{
        embedded: true,
        titlebarElement: titlebar,
        setCloseWarning: () => undefined,
        preservesDestination: () => false
      }}
    >
      <WorkspaceTabVisibility visible={visible} lazy={false}>
        <WorkspaceTabs
          tabs={[]}
          active={null}
          full={false}
          onSelect={() => undefined}
          onClose={() => undefined}
          onHide={() => undefined}
          renderTab={() => null}
          documentPane={null}
          directoryTab={directoryTab}
        />
      </WorkspaceTabVisibility>
    </DesktopWindowProvider>
  );
  const view = render(tree(false));
  expect(titlebar.textContent).toBe('');
  view.rerender(tree(true));
  expect(titlebar.textContent).toContain('目录工具栏');
});
