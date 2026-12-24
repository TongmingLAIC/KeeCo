import { expect, it } from 'vitest';
import { projectManagementRedirect } from './ProjectSessionEntry';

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
