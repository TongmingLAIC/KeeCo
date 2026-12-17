import { describe, expect, it } from 'vitest';
import {
  filterDiscoveredModels,
  selectableDiscoveredModelIDs,
  sortDiscoveredModels,
  toggleAllVisibleModels
} from './modelDiscoverySelection';

const models = [
  { id: 'deepseek-chat', displayName: 'DeepSeek V3', ownedBy: 'deepseek' },
  { id: 'glm-5-turbo', displayName: 'GLM-5 Turbo', ownedBy: 'zhipu' },
  { id: 'kimi-k2.6', displayName: 'Kimi K2.6', ownedBy: 'moonshot' }
];

describe('model discovery selection', () => {
  it('searches by display name, calling ID, and provider', () => {
    expect(filterDiscoveredModels(models, 'deepseek').map((model) => model.id)).toEqual([
      'deepseek-chat'
    ]);
    expect(filterDiscoveredModels(models, 'glm-5').map((model) => model.id)).toEqual([
      'glm-5-turbo'
    ]);
    expect(filterDiscoveredModels(models, 'moonshot').map((model) => model.id)).toEqual([
      'kimi-k2.6'
    ]);
  });

  it('sorts models naturally by display name without changing the source order', () => {
    const unsorted = [
      { id: 'gpt-10', displayName: 'GPT-10' },
      { id: 'glm-5', displayName: 'glm-5' },
      { id: 'gpt-2', displayName: 'GPT-2' },
      { id: 'claude-4' }
    ];

    expect(sortDiscoveredModels(unsorted).map((model) => model.id)).toEqual([
      'claude-4',
      'glm-5',
      'gpt-2',
      'gpt-10'
    ]);
    expect(unsorted.map((model) => model.id)).toEqual(['gpt-10', 'glm-5', 'gpt-2', 'claude-4']);
  });

  it('excludes already-added models from selectable IDs', () => {
    expect(selectableDiscoveredModelIDs(models, new Set(['glm-5-turbo']))).toEqual([
      'deepseek-chat',
      'kimi-k2.6'
    ]);
  });

  it('selects and clears only the visible selectable models', () => {
    expect(toggleAllVisibleModels(['glm-5-turbo'], ['deepseek-chat', 'kimi-k2.6'], true)).toEqual([
      'glm-5-turbo',
      'deepseek-chat',
      'kimi-k2.6'
    ]);
    expect(
      toggleAllVisibleModels(
        ['glm-5-turbo', 'deepseek-chat', 'kimi-k2.6'],
        ['deepseek-chat', 'kimi-k2.6'],
        false
      )
    ).toEqual(['glm-5-turbo']);
  });
});
