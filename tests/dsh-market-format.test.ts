import { describe, expect, it } from 'vitest';
import {
  parseDshMarketIndex,
  dshInstallSource,
  verifyDshBundleSource
} from '../packages/imports/src/dsh/market.js';

const indexUrl = 'https://market.example/catalog/index.json';
const version = (value = '1.0.0') => ({
  version: value,
  publishTimestamp: 1_700_000_000,
  source: { type: 'npm' }
});
const catalog = () => ({
  format: 1,
  title: { en: 'Tools', zh: '工具' },
  plugins: [
    {
      name: '@example/search',
      icon: './search.png',
      versions: [version('1.0.0'), version('2.0.0')]
    }
  ]
});

describe('DSH format-1 marketplace', () => {
  it('normalizes display metadata and sorts exact versions without installing code', () => {
    const parsed = parseDshMarketIndex({ ...catalog(), ignored: 'extension' }, indexUrl);
    expect(parsed.plugins[0]?.versions.map((entry) => entry.version)).toEqual(['2.0.0', '1.0.0']);
    expect(parsed.plugins[0]?.icon).toBe('https://market.example/catalog/search.png');
    expect(parsed.plugins[0]?.metadata).toEqual({ keywords: [], labels: [], sortKeys: {} });
    expect(parsed).not.toHaveProperty('ignored');
  });

  it('preserves zero metrics, drops unavailable values and verifies category declarations', () => {
    const raw = catalog();
    const parsed = parseDshMarketIndex(
      {
        ...raw,
        metadata: {
          categories: { tools: { title: 'Tools' } },
          sortKeys: { stars: { title: 'Stars', order: 'desc' } }
        },
        plugins: [{ ...raw.plugins[0], metadata: { category: 'tools', sortKeys: { stars: 0 } } }]
      },
      indexUrl
    );
    expect(parsed.plugins[0]?.metadata.sortKeys.stars).toBe(0);
    expect(() =>
      parseDshMarketIndex(
        { ...raw, plugins: [{ ...raw.plugins[0], metadata: { category: 'absent' } }] },
        indexUrl
      )
    ).toThrow();
  });

  it.each(['latest', '^1.0.0', 'v1.0.0', '01.0.0'])('rejects non-exact version %s', (value) => {
    const raw = catalog();
    expect(() =>
      parseDshMarketIndex(
        { ...raw, plugins: [{ ...raw.plugins[0], versions: [version(value)] }] },
        indexUrl
      )
    ).toThrow();
  });

  it('uses the version source, never the display repository, for installation', () => {
    const raw = catalog();
    const parsed = parseDshMarketIndex(
      {
        ...raw,
        plugins: [{ ...raw.plugins[0], repository: { url: 'https://github.com/display/only' } }]
      },
      indexUrl
    );
    expect(dshInstallSource(parsed.plugins[0]!, '1.0.0')).toEqual({
      name: '@example/search',
      version: '1.0.0',
      source: { type: 'npm' }
    });
  });

  it('requires pinned Git commits and contained package directories', () => {
    const raw = catalog();
    const withSource = (source: unknown) => ({
      ...raw,
      plugins: [{ ...raw.plugins[0], versions: [{ ...version(), source }] }]
    });
    const source = {
      type: 'git',
      url: 'https://github.com/example/plugins.git',
      commit: 'a'.repeat(40),
      path: 'packages/search'
    };
    expect(
      parseDshMarketIndex(withSource(source), indexUrl).plugins[0]?.versions[0]?.source
    ).toEqual(source);
    expect(() =>
      parseDshMarketIndex(withSource({ ...source, commit: 'main' }), indexUrl)
    ).toThrow();
    expect(() =>
      parseDshMarketIndex(withSource({ ...source, path: '../outside' }), indexUrl)
    ).toThrow();
    expect(() =>
      parseDshMarketIndex(
        withSource({ ...source, url: 'https://user:secret@github.com/example/plugins.git' }),
        indexUrl
      )
    ).toThrow();
  });

  it('rejects duplicate package coordinates and checks fetched package identity', () => {
    const raw = catalog();
    expect(() =>
      parseDshMarketIndex({ ...raw, plugins: [...raw.plugins, ...raw.plugins] }, indexUrl)
    ).toThrow();
    const target = dshInstallSource(parseDshMarketIndex(raw, indexUrl).plugins[0]!, '1.0.0');
    expect(() =>
      verifyDshBundleSource(target, {
        name: target.name,
        version: '2.0.0',
        dsh: { bundle: { patch: 'cordis.patch.yml' } }
      })
    ).toThrow('身份');
    expect(() =>
      verifyDshBundleSource(target, { name: target.name, version: target.version })
    ).toThrow('Bundle');
    expect(
      verifyDshBundleSource(target, {
        name: target.name,
        version: target.version,
        dsh: { bundle: { patch: 'cordis.patch.yml' } }
      }).format
    ).toBe('dsh');
  });
});
