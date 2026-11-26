import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  userTaskDefaultsFromWire,
  userTaskDefaultsStorageKey,
  userTaskDefaultsToWire,
  defaultUserTaskDefaults,
  normalizeUserTaskDefaults,
  readUserTaskDefaults,
  updateUserTaskDefaults,
  writeUserTaskDefaults
} from './userTaskDefaults';

afterEach(() => {
  window.localStorage.removeItem(userTaskDefaultsStorageKey);
  writeUserTaskDefaults(defaultUserTaskDefaults);
});

describe('userTaskDefaults', () => {
  it('falls back to product defaults for missing or invalid storage', () => {
    expect(normalizeUserTaskDefaults(null)).toEqual(defaultUserTaskDefaults);
    expect(
      normalizeUserTaskDefaults({
        modelId: '  ',
        permission: 'unknown',
        thinking: 1,
        speed: 'turbo'
      })
    ).toEqual(defaultUserTaskDefaults);
  });

  it('persists valid collaboration defaults for later collaborations', () => {
    writeUserTaskDefaults({
      modelId: 'auto',
      permission: 'always_ask',
      thinking: 'high',
      speed: 'fast',
      pluginIds: ['platform-web-search']
    });
    updateUserTaskDefaults({ speed: 'stable' });
    expect(
      JSON.parse(window.localStorage.getItem(userTaskDefaultsStorageKey) ?? '{}')
    ).toMatchObject({
      modelId: 'auto',
      permission: 'always_ask',
      thinking: 'high',
      speed: 'stable'
    });
  });

  it('maps stored collaboration defaults to the backend wire shape', () => {
    expect(
      userTaskDefaultsFromWire(
        userTaskDefaultsToWire({
          modelId: 'auto',
          permission: 'full_access',
          thinking: 'low',
          speed: 'fast',
          pluginIds: ['platform-web-search']
        })
      )
    ).toEqual({
      modelId: 'auto',
      permission: 'full_access',
      thinking: 'low',
      speed: 'fast',
      pluginIds: ['platform-web-search']
    });
  });

  it('migrates legacy zh-CN stored values to the wire shape', () => {
    expect(
      normalizeUserTaskDefaults({
        modelId: 'auto',
        permission: '完全访问',
        thinking: '低',
        speed: '快速',
        pluginIds: ['platform-web-reader', 'platform-web-reader']
      })
    ).toEqual({
      modelId: 'auto',
      permission: 'full_access',
      thinking: 'low',
      speed: 'fast',
      pluginIds: ['platform-web-reader']
    });
  });
});

it('retains live settings but reports failed persistence instead of claiming a save', () => {
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('quota');
  });
  try {
    expect(updateUserTaskDefaults({ thinking: 'high' })).toBe(false);
    expect(readUserTaskDefaults().thinking).toBe('high');
  } finally {
    storage.mockRestore();
  }
  expect(updateUserTaskDefaults({ thinking: 'high' })).toBe(true);
  expect(JSON.parse(localStorage.getItem(userTaskDefaultsStorageKey)!)).toMatchObject({
    thinking: 'high'
  });
});

it('defaults to risk-only approval while preserving explicit older choices', () => {
  expect(normalizeUserTaskDefaults(null).permission).toBe('on_risk');
  expect(normalizeUserTaskDefaults({ permission: 'on_demand' }).permission).toBe('on_demand');
  expect(normalizeUserTaskDefaults({ permission: '帮我批准' }).permission).toBe('on_demand');
  expect(userTaskDefaultsFromWire(userTaskDefaultsToWire(defaultUserTaskDefaults)).permission).toBe(
    'on_risk'
  );
});
