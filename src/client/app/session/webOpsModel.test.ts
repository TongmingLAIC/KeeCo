import { describe, expect, it } from 'vitest';
import type { ExecutionPluginCatalogItemView } from '../../shared/api/types';
import {
  mergeWebOpsPin,
  webOpsActionCopy,
  webOpsAuthorized,
  webOpsComputerDriverBlocked,
  webOpsContributionDescription,
  webOpsNodeState,
  webOpsPrefill,
  webOpsSessionItem
} from './webOpsModel';
import type { PluginPackage } from '../pages/pluginLibraryPresentation';

const appweave = {
  packageId: 'pkg',
  packageKey: '@keeco/plugins/appweave',
  builtin: 'appweave',
  digest: 'sha256:appweave',
  originalVersion: '1.0.0',
  name: '灵玑织语',
  summary: '织语从授权的网站或数据库提炼业务模型。',
  components: [],
  publicActions: [
    {
      id: 'appweave.capture',
      title: '录制网站证据',
      description: '在已授权的网站标签页里录制操作和网络请求。',
      translations: {
        'zh-CN': {
          title: '录制网站证据',
          description: '在已授权的网站标签页里录制操作和网络请求。'
        },
        en: {
          title: 'Record website evidence',
          description: 'Record interactions in an authorized tab.'
        }
      }
    },
    { id: 'appweave.task.collect', title: '校验并收卷', description: '运行织语的校验和收卷流程。' }
  ],
  capabilityGroups: [
    {
      id: 'evidence',
      title: '证据采集',
      summary: '录制与探查授权范围内的材料。',
      capabilities: ['appweave.capture', 'appweave.database.probe']
    }
  ]
} as unknown as PluginPackage;

const installable = {
  platformState: undefined,
  runtimeControl: undefined
} as Partial<PluginPackage>;
const platform = (active: boolean) =>
  ({ platformState: active ? 'active' : 'installed_disabled' }) as PluginPackage;

function item(
  overrides: Partial<ExecutionPluginCatalogItemView> = {}
): ExecutionPluginCatalogItemView {
  return {
    id: 'item',
    packageKey: '@keeco/plugins/appweave',
    selectable: true,
    availability: 'ready',
    configurationRequired: false,
    configurationStatus: 'not_required',
    contract: 'cordis',
    category: 'plugins',
    name: '灵玑织语',
    summary: '',
    providerName: '',
    removable: true,
    abilities: [],
    surfaces: [],
    ...overrides
  } as ExecutionPluginCatalogItemView;
}

describe('webOpsActionCopy', () => {
  it('uses declared translations for the requested language', () => {
    expect(webOpsActionCopy(appweave, 'appweave.capture', 'zh-CN')).toEqual({
      title: '录制网站证据',
      description: '在已授权的网站标签页里录制操作和网络请求。'
    });
    expect(webOpsActionCopy(appweave, 'appweave.capture', 'en-US')).toEqual({
      title: 'Record website evidence',
      description: 'Record interactions in an authorized tab.'
    });
  });

  it('falls back to the source copy when a locale is undeclared', () => {
    expect(webOpsActionCopy(appweave, 'appweave.task.collect', 'en')).toEqual({
      title: '校验并收卷',
      description: '运行织语的校验和收卷流程。'
    });
  });

  it('returns undefined for actions the package does not declare', () => {
    expect(webOpsActionCopy(appweave, 'appweave.skills.export', 'zh-CN')).toBeUndefined();
  });
});

describe('webOpsNodeState', () => {
  it('reads platform tools as ready only while active', () => {
    expect(webOpsNodeState('active', platform(true), undefined)).toBe('ready');
    expect(webOpsNodeState('installed_disabled', platform(false), undefined)).toBe(
      'needs-activation'
    );
  });

  it('requires a live, configured session row for installable products', () => {
    expect(webOpsNodeState('active', appweave, item())).toBe('ready');
    expect(
      webOpsNodeState(
        'active',
        appweave,
        item({ configurationRequired: true, configurationStatus: 'unconfigured' })
      )
    ).toBe('needs-activation');
    expect(webOpsNodeState('active', appweave, item({ selectable: false }))).toBe(
      'needs-activation'
    );
    expect(webOpsNodeState('active', appweave, item({ availability: 'unavailable' }))).toBe(
      'needs-activation'
    );
    expect(webOpsNodeState('active', appweave, undefined)).toBe('needs-activation');
  });

  it('reads everything short of an active install as absent', () => {
    expect(webOpsNodeState('not-installed', { ...appweave, ...installable }, item())).toBe(
      'absent'
    );
    expect(webOpsNodeState('other-version', { ...appweave, ...installable }, item())).toBe(
      'absent'
    );
  });

  it('reads a disabled runtime control as needing activation', () => {
    const disabled = {
      platformState: undefined,
      runtimeControl: { key: 'appweave', revision: 1, active: false, status: 'disabled' }
    } as PluginPackage;
    expect(webOpsNodeState('installed_disabled', disabled, undefined)).toBe('needs-activation');
  });

  it('never calls a platform tool absent: a missing row still means not enabled', () => {
    const browser = { ...appweave, builtin: 'browser' } as unknown as PluginPackage;
    expect(
      webOpsNodeState('not-installed', { ...browser, ...installable }, undefined, 'browser')
    ).toBe('needs-activation');
    expect(webOpsNodeState('not-installed', { ...browser, ...installable }, undefined)).toBe(
      'absent'
    );
  });

  it('reads platform facts over the catalog status for platform tools', () => {
    const computer = {
      platformState: undefined,
      runtimeControl: { key: 'computer', revision: 3, active: true, status: 'enabled' }
    } as unknown as PluginPackage;
    expect(webOpsNodeState('not-installed', computer, undefined, 'computer')).toBe('ready');
  });
});

describe('webOpsComputerDriverBlocked', () => {
  const gates = (driver: 'verified' | 'failed' | 'unconfigured') =>
    ({
      driver,
      reachability: 'unknown',
      keecoAuthorization: 'unknown',
      osAuthorization: 'unknown'
    }) as const;

  it('blocks on a failed driver pin or a non-macOS host', () => {
    expect(webOpsComputerDriverBlocked({ gates: gates('failed'), capabilities: null })).toBe(true);
    expect(
      webOpsComputerDriverBlocked({
        gates: undefined,
        capabilities: { platform: { os: 'windows' } } as never
      })
    ).toBe(true);
  });

  it('stays unblocked for a verified driver on macOS and without any status', () => {
    expect(
      webOpsComputerDriverBlocked({
        gates: gates('verified'),
        capabilities: { platform: { os: 'macos' } } as never
      })
    ).toBe(false);
    expect(webOpsComputerDriverBlocked(undefined)).toBe(false);
    expect(webOpsComputerDriverBlocked({ gates: undefined, capabilities: null })).toBe(false);
  });
});

describe('webOpsSessionItem', () => {
  it('matches the session catalog row by normalized package key', () => {
    expect(webOpsSessionItem(appweave, [item()])).toEqual(item());
    expect(webOpsSessionItem(appweave, [item({ packageKey: 'something-else' })])).toBeUndefined();
    expect(webOpsSessionItem(appweave, undefined)).toBeUndefined();
  });
});

describe('webOpsPrefill', () => {
  it('stages a leading operation token plus a directive, never a submit', () => {
    expect(webOpsPrefill('appweave.capture')).toBe(
      '/appweave.capture 请用织语在当前网站标签页录制我要执行的操作，并采集页面与接口证据。'
    );
    expect(webOpsPrefill('klein.draft')).toBe(
      '/klein.draft 请用拓镜为当前网站起草工作流，业务步骤是：'
    );
  });

  it('keeps an unknown action as its bare token', () => {
    expect(webOpsPrefill('appweave.setup')).toBe('/appweave.setup');
  });
});

describe('webOpsAuthorized', () => {
  it('is false without a session row', () => {
    expect(webOpsAuthorized(undefined)).toBe(false);
  });

  it('accepts not-required and configured rows, rejects unconfigured ones', () => {
    expect(webOpsAuthorized(item())).toBe(true);
    expect(
      webOpsAuthorized(item({ configurationRequired: true, configurationStatus: 'configured' }))
    ).toBe(true);
    expect(
      webOpsAuthorized(item({ configurationRequired: true, configurationStatus: 'invalid' }))
    ).toBe(false);
  });
});

describe('webOpsContributionDescription', () => {
  it('joins the product summary with declared capability groups', () => {
    const description = webOpsContributionDescription(appweave, 'zh-CN');
    expect(description).toContain('织语从授权的网站或数据库提炼业务模型。');
    expect(description).toContain('- 证据采集：录制与探查授权范围内的材料。');
    expect(description).toContain('appweave.capture、appweave.database.probe');
  });

  it('falls back to group source copy for undeclared locales', () => {
    expect(webOpsContributionDescription(appweave, 'en')).toContain('- 证据采集：');
  });
});

describe('mergeWebOpsPin', () => {
  const selection = { installationId: 'i1', controlVersion: 3, operations: ['appweave.capture'] };

  it('appends a new pin carrying the named operations', () => {
    expect(mergeWebOpsPin([], selection, ['appweave.capture'])).toEqual([selection]);
  });

  it('unions the missing operations into an existing pin of the same plugin', () => {
    const pins = [{ installationId: 'i1', controlVersion: 2, operations: ['appweave.setup'] }];
    expect(mergeWebOpsPin(pins, selection, ['appweave.capture'])).toEqual([
      {
        installationId: 'i1',
        controlVersion: 2,
        operations: ['appweave.setup', 'appweave.capture']
      }
    ]);
  });

  it('stops growing beyond the 32-pin composition cap', () => {
    const pins = Array.from({ length: 32 }, (_, index) => ({
      installationId: 'pin-' + index,
      controlVersion: 1,
      operations: []
    }));
    expect(mergeWebOpsPin(pins, selection, ['appweave.capture'])).toHaveLength(32);
    expect(
      mergeWebOpsPin(pins, selection, ['appweave.capture']).find(
        (pin) => 'installationId' in pin && pin.installationId === 'i1'
      )
    ).toBeUndefined();
  });

  it('deduplicates by the selection key, not by object identity', () => {
    const pins = [selection];
    expect(mergeWebOpsPin(pins, { ...selection }, ['appweave.capture'])).toEqual([
      { installationId: 'i1', controlVersion: 3, operations: ['appweave.capture'] }
    ]);
  });
});
