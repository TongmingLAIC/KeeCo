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
  'resolves %s deep links without listing them beside the market',
  (category) => {
    const path = `/settings/capabilities/${category}`;
    expect(isSettingsManagedPath(path)).toBe(true);
    expect(isSettingsManagedPath(`/market/${category}`)).toBe(false);
    expect(settingsSectionFor(path)).toBe(`capability-${category}`);
    // The settings navigation no longer repeats the market's capability
    // entries; management lives under the tool panel's capability market.
    for (const options of [{}, { local: true }, { native: true }])
      expect(
        translatedSettingsGroups(options)
          .flatMap((group) => group.items)
          .some((item) => item.href === path)
      ).toBe(false);
  }
);

it('keeps permissions within each capability and exposes no authorization overview', () => {
  for (const options of [{}, { local: true }, { native: true }]) {
    const items = translatedSettingsGroups(options).flatMap((group) => group.items);
    expect(items.map((item) => item.id)).not.toContain('authorizations');
    expect(items.map((item) => item.href)).not.toContain('/settings/capabilities/applications');
  }
});
