import { useSessionExtensions } from './useSessionExtensions';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { UISurfaceProvider, UISurfaceRegistry } from '@keeco/shared/pluginUI/index';
import {
  useSessionContribution,
  type SessionExtensionOwner
} from '@keeco/shared/pluginUI/sessionExtensions';
import { PluginWorkspaceSurface, type PluginWorkspaceTab } from '@keeco/shared/pluginUI/workspace';

it('removes only the revoked plugin contribution and workspace while retaining the host draft and other plugins', async () => {
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const source = {
    bundledPluginKey: 'test',
    moduleId: 'test',
    version: '1.0.0',
    generation: 'one'
  };
  function Extension(owner: SessionExtensionOwner) {
    const { workspace } = owner;
    const [count, setCount] = useState(0);
    useSessionContribution(owner, {
      key: 'test',
      panels: {
        header: <span>Extension title</span>,
        changes: <span>Changes {count}</span>,
        footer: <span>Extension footer</span>
      },
      composer: {
        key: 'test',
        controls: <button onClick={() => setCount(count + 1)}>Controls {count}</button>
      },
      actions: [
        {
          key: 'open',
          label: 'Open extension',
          onExecute: () =>
            workspace?.open({
              key: 'test-view',
              kind: 'plugin',
              pluginKey: 'test',
              view: 'view',
              version: 1,
              title: 'Extension'
            })
        }
      ],
      workspace: [{ pluginKey: 'test', view: 'view', render: () => <p>Owned view {count}</p> }]
    });
    return null;
  }
  const remove = registry.registerSlot(
    root,
    source,
    { name: 'session.extensions', id: 'test' },
    async () => Extension
  );
  const other = registry.registerSlot(
    root,
    { ...source, bundledPluginKey: 'other', moduleId: 'other' },
    { name: 'session.extensions', id: 'other' },
    async () => (owner) => {
      useSessionContribution(owner, {
        key: 'other',
        composer: { key: 'other', controls: <p>Other controls</p> }
      });
      return null;
    }
  );
  function Host() {
    const [draft, setDraft] = useState('Unsent draft');
    const [tabs, setTabs] = useState<PluginWorkspaceTab[]>([]);
    const [active, setActive] = useState<string | null>(null);
    const ui = useSessionExtensions({
      scopeKey: 'test-session',
      sessionId: 'session',
      workspace: {
        tabs,
        active,
        open: (tab) => {
          setTabs([tab]);
          setActive(tab.key);
        },
        hideIfActive: () => setActive(null),
        closeMany: (keys) => {
          setTabs((previous) => previous.filter((tab) => !keys.includes(tab.key)));
          setActive(null);
        }
      }
    });
    return (
      <>
        <input
          aria-label="draft"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        />
        {ui.surface}
        {ui.panels.map((panel) => (
          <section key={panel.id}>
            {panel.header}
            {panel.changes}
            {panel.footer}
          </section>
        ))}
        {ui.actions.map((action) => (
          <button key={action.key} onClick={action.onExecute}>
            {action.label}
          </button>
        ))}
        {ui.composer.map((entry) => (
          <section key={entry.key}>{entry.controls}</section>
        ))}
        {tabs.map((tab) => (
          <section key={tab.key} aria-label={tab.title}>
            <PluginWorkspaceSurface tab={tab} contributions={ui.workspace} />
          </section>
        ))}
      </>
    );
  }
  const view = render(
    <UISurfaceProvider value={registry}>
      <Host />
    </UISurfaceProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Open extension' }));
  fireEvent.click(screen.getByRole('button', { name: 'Controls 0' }));
  expect(await screen.findByText('Owned view 1')).toBeTruthy();
  const draft = screen.getByRole('textbox', { name: 'draft' });
  expect(screen.getByText('Changes 1')).toBeTruthy();
  expect(screen.getByText('Extension title')).toBeTruthy();
  expect(screen.getByText('Extension footer')).toBeTruthy();
  const otherControls = screen.getByText('Other controls');
  act(() => remove());
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Extension' })).toBeNull());
  expect(screen.queryByRole('button', { name: 'Open extension' })).toBeNull();
  expect(screen.queryByText('Changes 1')).toBeNull();
  expect(screen.queryByText('Extension title')).toBeNull();
  expect(screen.queryByText('Extension footer')).toBeNull();
  expect(screen.queryByText('Controls 1')).toBeNull();
  expect(screen.getByRole('textbox', { name: 'draft' })).toBe(draft);
  expect((draft as HTMLInputElement).value).toBe('Unsent draft');
  expect(screen.getByText('Other controls')).toBe(otherControls);
  let restored!: () => void;
  act(() => {
    restored = registry.registerSlot(
      root,
      { ...source, generation: 'two' },
      { name: 'session.extensions', id: 'test' },
      async () => Extension
    );
  });
  expect(await screen.findByRole('button', { name: 'Open extension' })).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Extension' })).toBeNull();
  expect(screen.getByRole('textbox', { name: 'draft' })).toBe(draft);
  act(() => restored());
  act(() => other());
  view.unmount();
});
