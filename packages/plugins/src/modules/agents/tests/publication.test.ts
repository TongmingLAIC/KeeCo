import { describe, expect, it } from 'vitest';
import { NATIVE_ARTIFACT_DEPENDENCY } from '@keeco/agent-platform';
import { AgentPublicationSource } from '../publication.js';

type NeedsStoreBinding = (dependency: { id: string; kind: string }) => boolean;

function needsBindingOf(options: { allowLocalModelDependencies?: boolean }): NeedsStoreBinding {
  const source = new AgentPublicationSource(
    {} as never,
    {} as never,
    {} as never,
    undefined,
    options
  );
  return (dependency) =>
    (
      source as unknown as {
        needsStoreBinding(dependency: { id: string; kind: string }): boolean;
      }
    ).needsStoreBinding(dependency);
}

describe('AgentPublicationSource dependency closure', () => {
  it('keeps the store closure for every non-native, non-skill dependency by default', () => {
    const needsBinding = needsBindingOf({});
    expect(needsBinding({ id: 'model-1', kind: 'model' })).toBe(true);
    expect(needsBinding({ id: 'plugin-1', kind: 'plugin' })).toBe(true);
    expect(needsBinding({ id: 'workflow-1', kind: 'workflow' })).toBe(true);
    expect(needsBinding({ id: NATIVE_ARTIFACT_DEPENDENCY, kind: 'artifact' })).toBe(false);
    expect(needsBinding({ id: 'skill-1', kind: 'skill' })).toBe(false);
  });

  it('a local host exempts model pins from the store closure, nothing else', () => {
    const needsBinding = needsBindingOf({ allowLocalModelDependencies: true });
    expect(needsBinding({ id: 'model-1', kind: 'model' })).toBe(false);
    // The exemption is scoped to the kind, not to any model-shaped id.
    expect(needsBinding({ id: 'model-1', kind: 'plugin' })).toBe(true);
    expect(needsBinding({ id: 'plugin-1', kind: 'plugin' })).toBe(true);
    expect(needsBinding({ id: 'skill-1', kind: 'skill' })).toBe(false);
    expect(needsBinding({ id: NATIVE_ARTIFACT_DEPENDENCY, kind: 'artifact' })).toBe(false);
  });
});
