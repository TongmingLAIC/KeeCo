import { describe, expect, it } from 'vitest';
import type { ResolvedExperienceSurface } from '@keeco/shared/sandbox/experience';
import { resolveArtifactWorkspace } from './artifactWorkspaceRoute';

describe('resolveArtifactWorkspace', () => {
  it('localizes ServiceRoute target failures forwarded from ExperienceSpec', () => {
    const surface: ResolvedExperienceSurface = {
      id: 'ui',
      kind: 'workspace',
      title: '工作区',
      serviceName: 'webui',
      servicePath: 'https://evil.example/embed',
      presentation: 'embedded_frame'
    };
    const result = resolveArtifactWorkspace(
      {
        sandboxId: 'Sandbox00001',
        serviceName: 'webui',
        ready: true,
        routes: [{ serviceName: 'webui', state: 'active' }]
      },
      surface
    );
    expect(result?.ok).toBe(false);
    if (result && !result.ok) {
      expect(result.message).toContain('站内相对路径');
      expect(result.message).not.toContain('ExperienceSpec');
    }
  });
});
