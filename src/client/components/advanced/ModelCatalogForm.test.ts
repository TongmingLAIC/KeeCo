import { describe, expect, it } from 'vitest';
import { modelSpecCatalogDefaults, modelSpecSelectionFields } from './ModelCatalogForm';

describe('ModelCatalogForm helpers', () => {
  it('maps model spec defaults without protocol fields', () => {
    expect(
      modelSpecCatalogDefaults({
        id: 'zai/glm-5.2',
        vendor: 'zai',
        publisher: 'Z.AI',
        officialName: 'GLM-5.2',
        baseModelName: 'GLM-5.2',
        displayName: 'GLM-5.2',
        modelTypes: ['text'],
        modelFeatures: ['chat'],
        modalities: ['text'],
        contextWindow: 131_072,
        maxOutputTokens: 8192,
        modelSource: 'open',
        description: '',
        openDocUrl: '',
        releaseDate: null,
        status: 'stable',
        builtin: false
      })
    ).toMatchObject({
      modelSpecId: 'zai/glm-5.2',
      baseModelName: 'GLM-5.2',
      contextLength: 131_072,
      modelVendor: 'Z.AI'
    });
  });

  it('clears public model id when selecting a new spec', () => {
    expect(
      modelSpecSelectionFields({
        id: 'zai/glm-5.2',
        vendor: 'zai',
        publisher: 'Z.AI',
        officialName: 'GLM-5.2',
        baseModelName: 'GLM-5.2',
        displayName: 'GLM-5.2',
        modelTypes: [],
        modelFeatures: [],
        modalities: [],
        contextWindow: 0,
        maxOutputTokens: 0,
        modelSource: 'unknown',
        description: '',
        openDocUrl: '',
        releaseDate: null,
        status: 'stable',
        builtin: false
      })
    ).toEqual({
      publicModelId: undefined,
      modelSpecId: 'zai/glm-5.2',
      baseModelName: 'GLM-5.2',
      name: 'GLM-5.2',
      modelVendor: 'Z.AI',
      modelTypes: [],
      capabilities: [],
      contextLength: undefined,
      modelSource: 'unknown'
    });
  });
});
