import { expect, it, vi } from 'vitest';
import { readProjectReference } from './readProjectReference';
import { listProjectMaterials } from '@keeco/plugins/projects/client/projectApi';

vi.mock('@keeco/shared/pluginUI/workspaceServices', () => ({
  optionalWorkspaceService: () => undefined
}));
vi.mock('@keeco/plugins/projects/client/projectApi', () => ({ listProjectMaterials: vi.fn() }));

it('does not fetch a replacement for a pinned snapshot when its reader is absent', async () => {
  await expect(readProjectReference('project', 'reference', 'inspect')).rejects.toThrow(
    '当前入口不可用。'
  );
  expect(listProjectMaterials).not.toHaveBeenCalled();
});
