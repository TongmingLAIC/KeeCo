import { render, cleanup } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkspaceTabVisibility } from './WorkspaceTabVisibility';
import { readResourceTab, workspaceResourcePolicy } from './workspaceResourceRegistry';
import { workspaceTabLabel } from './workspaceTabLabel';
afterEach(cleanup);
it('restores a discovered resource before its first render and strips untrusted data', () => {
  const resourceId = '019a1563-a123-7000-8000-000000000001';
  const tab = {
    key: 'resource:terminal:' + resourceId,
    provider: 'terminal',
    resourceId,
    kind: 'resource',
    version: 1,
    title: 'Test'
  };
  expect(workspaceResourcePolicy(tab.provider)?.View).toBeDefined();
  expect(readResourceTab({ ...tab, key: 'other', secret: 'never saved' })).toEqual(tab);
  expect(readResourceTab({ ...tab, resourceId: 'untrusted' })).toBeUndefined();
  expect(readResourceTab({ ...tab, version: 2 })).toBeUndefined();
  expect(readResourceTab({ ...tab, provider: 'missing' })).toBeUndefined();
});
it('disambiguates identical filenames without changing file identity', () => {
  const a = {
    key: 'a',
    kind: 'project-file' as const,
    projectId: 'project',
    path: 'server/index.ts',
    title: 'index.ts'
  };
  const b = { ...a, key: 'b', path: 'client/index.ts' };
  expect(workspaceTabLabel(a, [a, b]).label).toBe('server/index.ts');
  expect(workspaceTabLabel(b, [a, b]).label).toBe('client/index.ts');
  expect(workspaceTabLabel(a, [a]).label).toBe('index.ts');
});
it('does not initialize an unvisited resource, and hiding retains its component', () => {
  const mount = vi.fn();
  function View() {
    mount();
    return <span>screen</span>;
  }
  const view = render(
    <WorkspaceTabVisibility visible={false} lazy>
      <View />
    </WorkspaceTabVisibility>
  );
  expect(mount).not.toHaveBeenCalled();
  view.rerender(
    <WorkspaceTabVisibility visible lazy>
      <View />
    </WorkspaceTabVisibility>
  );
  expect(view.getByText('screen')).toBeTruthy();
  view.rerender(
    <WorkspaceTabVisibility visible={false} lazy>
      <View />
    </WorkspaceTabVisibility>
  );
  expect(view.getByText('screen')).toBeTruthy();
});
