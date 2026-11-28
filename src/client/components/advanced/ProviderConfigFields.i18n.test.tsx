import { expect, it } from 'vitest';
import en from '../../shared/locales/interface-en-US.json';
import zh from '../../shared/locales/interface-zh-CN.json';
import { setupI18n } from '@keeco/shared/i18n';
import { App } from '@keeco/components/basic';
import { render, screen } from '@testing-library/react';
import { ProviderConfigFields } from './ProviderConfigFields';

/**
 * `interfaceCopy` falls back to the Chinese source when a key is not
 * registered, so an unregistered string silently shows Chinese in the English
 * interface. The daily spend ceiling shipped that way: the field was added
 * without a locale entry and only a render in English catches it.
 */
it('renders the daily spend ceiling in English instead of falling back to Chinese', async () => {
  const i18n = setupI18n();
  await i18n.changeLanguage('en-US');
  try {
    render(
      <App>
        <ProviderConfigFields requireApiKey={false} />
      </App>
    );
    expect(screen.getByText('Daily spend ceiling (micro-units)')).toBeTruthy();
    expect(
      screen.getByText(
        'Counted in micro-units of the pricing currency (1 currency unit = 1,000,000 micro-units).'
      )
    ).toBeTruthy();
  } finally {
    await i18n.changeLanguage('zh-CN');
  }
});

it('registers the daily spend ceiling copy in both locales', () => {
  for (const key of [
    '每日消费上限（微单位）',
    '按计价货币的微单位计（1 货币单位 = 1,000,000 微单位）。'
  ] as const) {
    expect(zh[key], key).toBeTruthy();
    expect(en[key], key).toBeTruthy();
    expect(en[key], key).not.toBe(zh[key]);
  }
});
