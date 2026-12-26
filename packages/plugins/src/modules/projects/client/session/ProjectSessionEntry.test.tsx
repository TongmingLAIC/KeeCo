import { expect, it, vi } from 'vitest';
// The session-window host pulls the whole session surface; these are pure
// mapping tests, so the main-tab host is stubbed out of the import graph.
vi.mock('../workspace/WorkspaceMainTabs', () => ({ useWorkspaceMainTabs: () => undefined }));
const { projectManagementRedirect, projectPanelRequest } = await import('./ProjectSessionEntry');

it('preserves project and view references when retiring the overview', () => {
  expect(projectManagementRedirect('?project=owned-id')).toBe('/projects?project=owned-id');
  expect(projectManagementRedirect('?project=owned-id&tab=memory')).toBe(
    '/projects?project=owned-id&tab=memory'
  );
  expect(projectManagementRedirect('?project=owned-id&tab=overview')).toBe(
    '/projects?project=owned-id'
  );
  expect(projectManagementRedirect('?navigation=projects')).toBe('/projects');
});

it('keeps new conversations and resource handoffs inside Session', () => {
  for (const search of [
    '',
    '?project=owned-id&compose=1',
    '?project=owned-id&comparison=reference',
    '?project=owned-id&documentId=document'
  ]) {
    expect(projectManagementRedirect(search)).toBeNull();
  }
});

it('maps project references into dock panel requests and drops the retired overview tab', () => {
  expect(projectPanelRequest('?project=owned-id')).toEqual({
    projectId: 'owned-id',
    tab: undefined
  });
  expect(projectPanelRequest('?project=owned-id&tab=memory')).toEqual({
    projectId: 'owned-id',
    tab: 'memory'
  });
  expect(projectPanelRequest('?project=owned-id&tab=overview')).toEqual({
    projectId: 'owned-id',
    tab: undefined
  });
});

it('leaves compose conversations and resource handoffs outside the panel', () => {
  for (const search of [
    '',
    '?navigation=projects',
    '?project=owned-id&compose=1',
    '?project=owned-id&comparison=reference',
    '?project=owned-id&documentId=document'
  ]) {
    expect(projectPanelRequest(search)).toBeNull();
  }
});
