import { expect, it } from 'vitest';
import {
  settingsSectionFor,
  isSettingsManagedPath,
  translatedSettingsGroups
} from './settingsNavigation';

it.each([
  ['/market/plugin', 'plugins'],
  ['/market/skill', 'skills'],
  ['/market/agent', 'agents'],
  ['/market/workflow', 'workflows'],
  ['/market/models/detail', 'models'],
  ['/market/agents/detail', 'agents'],
  ['/market/workflows/detail', 'workflows'],
  ['/settings/capabilities/plugins', 'capability-plugins']
])('retains the settings category for nested destination %s', (path, section) => {
  expect(settingsSectionFor(path)).toBe(section);
});

it.each(['appearance', 'preferences', 'voice', 'performance', 'collaboration', 'decisions'])(
  'keeps the previous %s link in the consolidated general item',
  (section) => expect(settingsSectionFor('/settings', `?section=${section}`)).toBe('general')
);

it('removes the separate service connection entry on desktop and native mobile', () => {
  expect(isSettingsManagedPath('/profile/connections')).toBe(true);
  expect(
    translatedSettingsGroups({ native: true, local: true })
      .flatMap((g) => g.items)
      .some((i) => String(i.id) === 'connections')
  ).toBe(false);
});

it.each([{ local: true }, { native: true }, { native: true, local: true }])(
  'does not expose account-only destinations for a client host: %j',
  (options) => {
    const groups = translatedSettingsGroups(options);
    const destinations = groups.flatMap((group) => group.items.map((item) => item.href));
    expect(destinations).not.toContain('/profile');
    expect(destinations).not.toContain('/profile/api-keys');
    expect(destinations).not.toContain('/profile/token');
    expect(destinations).not.toContain('/profile/billing');
    expect(destinations.includes('/profile/devices')).toBe(
      !('native' in options && options.native)
    );
    expect(destinations).not.toContain('/profile/connections');
  }
);

it.each([false, true])('routes to an available management scope with local=%s', (local) => {
  const adminLink = (tenantId: string) =>
    translatedSettingsGroups({ local, managementScopes: [{ tenantId }] })
      .flatMap((group) => group.items)
      .find((item) => item.id === 'management')?.href;
  expect(adminLink('')).toBe('/platform');
  expect(adminLink('tenant')).toBe('/console');
});

it('names the management entry after its destination, matching the sidebar', () => {
  const link = (tenantId: string) =>
    translatedSettingsGroups({ managementScopes: [{ tenantId }] })
      .flatMap((group) => group.items)
      .find((item) => item.id === 'management');
  expect(link('')?.label).toBe('平台管理');
  expect(link('')?.navigationIcon).toBe('platform');
  expect(link('tenant')?.label).toBe('控制台');
  expect(link('tenant')?.navigationIcon).toBe('console');
});

it('keeps the account and account resource destinations for Web', () => {
  const destinations = translatedSettingsGroups().flatMap((group) =>
    group.items.map((item) => item.href)
  );
  expect(destinations).toContain('/profile');
  expect(destinations).toContain('/profile/api-keys');
  expect(destinations).toContain('/profile/token');
  expect(destinations).toContain('/profile/billing');
});

it('exposes a dedicated model destination on Web, desktop and native hosts', () => {
  for (const options of [{}, { local: true }, { native: true, local: true }]) {
    expect(
      translatedSettingsGroups(options)
        .flatMap((group) => group.items)
        .some((item) => item.href === '/settings/models')
    ).toBe(true);
  }
  expect(isSettingsManagedPath('/settings/models')).toBe(true);
  expect(settingsSectionFor('/settings/models')).toBe('models');
  expect(settingsSectionFor('/profile/model-access')).toBe('models');
});

it.each(['agents', 'plugins', 'skills', 'mcp'])(
  'exposes %s management on all hosts without conflating discovery',
  (category) => {
    const path = `/settings/capabilities/${category}`;
    expect(isSettingsManagedPath(path)).toBe(true);
    expect(isSettingsManagedPath(`/market/${category}`)).toBe(false);
    expect(settingsSectionFor(path)).toBe(`capability-${category}`);
    for (const options of [{}, { local: true }, { native: true }])
      expect(
        translatedSettingsGroups(options)
          .flatMap((group) => group.items)
          .some((item) => item.href === path)
      ).toBe(true);
  }
);

it('keeps permissions within each capability and exposes no authorization overview', () => {
  for (const options of [{}, { local: true }, { native: true }]) {
    const items = translatedSettingsGroups(options).flatMap((group) => group.items);
    expect(items.some((item) => item.id === 'authorizations')).toBe(false);
    expect(items.some((item) => item.href === '/settings/capabilities/applications')).toBe(false);
  }
});
