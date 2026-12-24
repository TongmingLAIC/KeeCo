import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import workspaces from '@keeco/plugins/composition/bindings/personal.workspace';
import analyses from '@keeco/plugins/composition/bindings/personal.analysis';
import {
  personalWorkspaceRegistrations,
  resolveWorkspaceProfile
} from '../apps/api/src/local-workspace-profile.js';
import { resolvePersonalAnalysis } from '../apps/api/src/personal-analysis.js';
import { unmountedSourceValidators } from '../apps/api/src/local-data-model-sources.js';

it.each(['projects', 'project-files', 'workspace-files', 'git', 'shell'])(
  'removing %s leaves only reachable personal workspace services',
  (removed) => {
    const profile = resolveWorkspaceProfile(workspaces.filter((entry) => entry.module !== removed));
    const ids = personalWorkspaceRegistrations(
      configSchema.parse({}),
      '/unused',
      undefined,
      undefined,
      profile
    ).map((entry) => entry.id);
    expect(profile.providers.some((entry) => entry.commandSandbox)).toBe(removed !== 'shell');
    expect(!!profile.folders).toBe(removed !== 'projects');
    if (removed === 'projects' || removed === 'project-files') {
      expect(profile.repositories).toBeUndefined();
      expect(ids).toEqual([]);
      return;
    }
    expect(profile.repositories).toBeDefined();
    expect(ids).toContain('local-workspace-files');
    expect(ids).toContain('local-workspace-execution');
    expect(ids.includes('local-workspace-git')).toBe(removed !== 'git');
  }
);

it('rejects duplicate providers and refuses unverified tool receipts without an analysis provider', async () => {
  expect(resolvePersonalAnalysis([])).toBeUndefined();
  expect(() => resolvePersonalAnalysis([...analyses, ...analyses])).toThrow('Duplicate provider');
  const validators = unmountedSourceValidators(() => undefined);
  const ref = {
    id: 'run',
    read: vi.fn(async () => {
      throw new Error('unused');
    })
  };
  await validators.native(ref, [{ role: 'user', content: 'hello' }]);
  await expect(validators.native(ref, [{ role: 'tool', toolCallId: 'call' }])).rejects.toThrow(
    'data_model_evidence_unavailable'
  );
  expect(ref.read).not.toHaveBeenCalled();
});
