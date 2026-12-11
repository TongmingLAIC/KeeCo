import { act, render, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { I18nextProvider } from 'react-i18next';
import { setupI18n } from './i18n';
import { assetDisplayView, useAssetDisplay } from './assetLocalization';
import { presentCall } from '../app/session/callPresentation';

const asset = {
  id: 'stable-key',
  name: '项目文件',
  description: '浏览目录',
  i18n: {
    defaultLocale: 'zh-CN',
    translations: {
      'zh-CN': { name: '项目文件', description: '浏览目录' },
      en: { name: 'Project files', description: 'Browse directories' }
    }
  }
};
afterEach(cleanup);

describe('localized asset presentation', () => {
  it('switches live without modifying the raw cached asset or its identity', async () => {
    const i18n = setupI18n();
    await i18n.changeLanguage('zh-CN');
    function Asset() {
      const localize = useAssetDisplay();
      const view = localize(asset);
      return (
        <div>
          {view.name} · {view.description}
        </div>
      );
    }
    render(
      <I18nextProvider i18n={i18n}>
        <Asset />
      </I18nextProvider>
    );
    expect(screen.getByText('项目文件 · 浏览目录')).toBeTruthy();
    await act(async () => {
      await i18n.changeLanguage('en-US');
    });
    expect(screen.getByText('Project files · Browse directories')).toBeTruthy();
    expect(asset.name).toBe('项目文件');
    expect(asset.i18n.translations.en.name).toBe('Project files');
    expect(assetDisplayView(asset, 'en-US').id).toBe('stable-key');
    expect(
      assetDisplayView(
        {
          name: 'Legacy',
          description: 'New English description',
          i18n: {
            defaultLocale: 'zh-CN',
            translations: {
              'zh-CN': { name: 'Legacy' },
              en: { description: 'New English description' }
            }
          }
        },
        'en-US'
      )
    ).toMatchObject({ description: 'New English description' });
  });

  it('renders historical call metadata in either language without resolving a live catalog', () => {
    const payload = {
      tool: 'plugin.historical-files',
      status: 'succeeded',
      toolDisplay: { provider: 'Project', operation: 'list', ...asset }
    };
    // Only the supported metadata fields belong to a persisted snapshot.
    const { id: _id, ...display } = payload.toolDisplay;
    expect(presentCall({ ...payload, toolDisplay: display }, 'en-US').label).toBe(
      'Project · Project files'
    );
    expect(presentCall({ ...payload, toolDisplay: display }, 'zh-CN').label).toBe(
      'Project · 项目文件'
    );
    expect(
      presentCall({ ...payload, tool: 'project.files.list', toolDisplay: display }, 'en-US').label
    ).toBe('Project · Project files');
    expect(
      presentCall({ ...payload, tool: 'project.files.list', toolDisplay: display }, 'zh-CN').label
    ).toBe('Project · 项目文件');
    expect(presentCall({ tool: 'workspace.files.list', status: 'succeeded' }, 'en-US').label).toBe(
      'Browse workspace files'
    );
    expect(presentCall({ tool: 'workspace.files.list', status: 'succeeded' }, 'zh-CN').label).toBe(
      '浏览工作区文件'
    );
    expect(
      presentCall(
        { tool: 'workspace.files.list', toolDisplay: { ...display, unsupportedField: true } },
        'en-US'
      ).label
    ).toBe('Browse workspace files');
  });
});

it('retains standard displayName and stable keys across repeated localized views', () => {
  const original = {
    displayName: 'Standard model',
    i18n: { defaultLocale: 'en', translations: { 'zh-CN': { name: '模型' } } }
  };
  const chinese = assetDisplayView(original, 'zh-CN');
  expect(chinese.displayName).toBe('模型');
  expect(assetDisplayView(chinese, 'fr').displayName).toBe('Standard model');
  const keyed = { name: '', key: 'stable-fallback' };
  expect(assetDisplayView(assetDisplayView(keyed, 'en'), 'fr').name).toBe('stable-fallback');
});
