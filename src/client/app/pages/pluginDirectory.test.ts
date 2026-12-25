import { describe, expect, it } from 'vitest';
import { arrangePluginShelves, catalogSections, pluginShelf } from './pluginDirectory';
import type { PluginPackage } from './pluginLibraryPresentation';

function plugin(
  name: string,
  fields: Partial<PluginPackage> & Pick<PluginPackage, 'packageKey'>
): {
  name: string;
  pkg: PluginPackage;
} {
  return {
    name,
    pkg: {
      packageId: name,
      digest: 'digest',
      originalVersion: '1.0.0',
      components: [],
      ...fields
    }
  };
}

describe('plugin directory shelves', () => {
  it('places the native controls with the other plugins for their platform', () => {
    const keys = [
      'android-accessibility',
      'android-assistant',
      'android-bluetooth-le',
      'android-call-screening',
      'android-device-policy',
      'android-downloads',
      'android-health',
      'android-launcher',
      'android-nfc',
      'android-messaging',
      'android-package-installer',
      'android-phone',
      'android-print',
      'android-provider',
      'android-wifi',
      'ios-carrier-messaging',
      'ios-dialer',
      'ios-health',
      'ios-launcher',
      'ios-print',
      'ios-provider',
      'ios-screen-time',
      'ios-wifi'
    ];
    const rows = keys.map((name) => plugin(name, { packageKey: '@keeco/plugins/' + name }));
    const shelves = arrangePluginShelves(rows.reverse(), 'zh-CN');
    expect(shelves.map(({ key }) => key)).toEqual(['keeco']);
    expect(shelves[0]?.rows.map(({ name }) => name)).toEqual(keys);
  });
  it('finds bundled workspaces by their aliases and keeps single-character searches focused', () => {
    const packages = [
      plugin('灵玑织语', { packageKey: 'appweave', hostKey: 'appweave' }),
      plugin('工作方法', { packageKey: 'work-methods', name: '工作方法', summary: '组织分析步骤' }),
      plugin('内容订阅', {
        packageKey: 'knowledge-subscription',
        hostKey: 'knowledge-subscription'
      })
    ].map(({ pkg }) => pkg);
    const names = (search: string) =>
      catalogSections(packages, 'zh-CN', {
        search,
        cardSummary: (pkg) => String(pkg.summary ?? '')
      }).sections.flatMap((section) => section.rows.map((row) => row.name));
    expect(names('织')).toEqual(['灵玑织语']);
    expect(names('组织')).toEqual(['工作方法']);
    expect(names('灵玑快报')).toEqual(['KeeCo 内容订阅']);
  });

  it('keeps purpose filters out of the shelf layout and orders each shelf', () => {
    const shelves = arrangePluginShelves(
      [
        plugin('Cursor', {
          packageKey: '@keeco/plugins/cursor',
          hostKey: 'cursor',
          section: 'builtin'
        }),
        plugin('GitHub', { packageKey: '@keeco/plugins/github', hostKey: 'github' }),
        plugin('飞书', { packageKey: '@keeco/plugins/feishu', hostKey: 'feishu', section: 'apps' }),
        plugin('灵玑拓镜', { packageKey: '@keeco/plugins/klein', hostKey: 'klein' }),
        plugin('灵玑织数', {
          packageKey: '@keeco/plugins/data',
          hostKey: 'data',
          section: 'linkee'
        }),
        plugin('灵玑织语', {
          packageKey: '@keeco/plugins/appweave',
          hostKey: 'appweave',
          section: 'linkee'
        }),
        plugin('KeeCo 权限许可', {
          packageKey: '@keeco/plugins/permission-control',
          hostKey: 'permission-control'
        }),
        plugin('KeeCo 模型路由', {
          packageKey: '@keeco/plugins/model-routing',
          hostKey: 'model-routing'
        }),
        plugin('KeeCo Monitor', {
          packageKey: '@keeco/plugins/monitor',
          hostKey: 'monitor',
          section: 'builtin'
        }),
        plugin('KeeCo 内容订阅', {
          packageKey: '@keeco/plugins/knowledge-subscription',
          hostKey: 'knowledge-subscription'
        }),
        plugin('KeeCo 织星', {
          packageKey: '@keeco/plugins/starmap',
          hostKey: 'starmap',
          section: 'builtin'
        }),
        plugin('KeeCo Office', {
          packageKey: '@keeco/plugins/documents',
          hostKey: 'documents',
          section: 'builtin'
        }),
        plugin('会议', {
          packageKey: '@keeco/plugins/meeting',
          hostKey: 'meeting',
          section: 'builtin'
        }),
        plugin('系统日历', {
          packageKey: '@keeco/plugins/calendar',
          hostKey: 'calendar',
          section: 'builtin'
        }),
        plugin('灵玑社区', {
          packageKey: '@keeco/plugins/linkee-community',
          hostKey: 'linkee-community',
          section: 'linkee'
        }),
        plugin('灵玑众忆', { packageKey: 'linkeemem', builtin: 'memory' }),
        plugin('KeeCo 创作', {
          packageKey: 'keeco-creation',
          builtin: 'keeco-creation',
          section: 'builtin'
        }),
        plugin('计划', { packageKey: 'keeco-command-plan', command: '/plan' }),
        plugin('压缩', { packageKey: 'keeco-command-compact', command: '/compact' }),
        plugin('记事', { packageKey: 'notes', authored: true }),
        plugin('Plane', { packageKey: 'plane', generatedBy: 'Klein' }),
        plugin('站点', { packageKey: 'site', generatedBy: 'AppWeave' }),
        plugin('外来工具', { packageKey: 'external-tool' }),
        plugin('社区作品', {
          packageKey: 'shared-board',
          origin: 'community',
          section: 'apps'
        })
      ],
      'zh-CN'
    );
    const names = (label: string) =>
      shelves.find((shelf) => shelf.label === label)!.rows.map((row) => row.name);

    expect(shelves.map((shelf) => shelf.label)).toEqual([
      '灵玑OS',
      'KeeCo 内置',
      '应用集成',
      '生成作品',
      '社区',
      '其他'
    ]);
    expect(names('灵玑OS')).toEqual(['灵玑社区', '灵玑众忆', '灵玑拓镜', '灵玑织语', '灵玑织数']);
    expect(names('KeeCo 内置')).toEqual([
      'KeeCo 织星',
      'KeeCo 创作',
      'KeeCo 权限许可',
      'KeeCo 模型路由',
      'KeeCo Monitor',
      'KeeCo Office',
      'KeeCo 内容订阅',
      '会议',
      '系统日历',
      '计划',
      '压缩'
    ]);
    expect(names('应用集成')).toEqual(['飞书', 'GitHub', 'Cursor']);
    expect(names('生成作品')).toEqual(['记事', 'Plane', '站点']);
    expect(names('社区')).toEqual(['社区作品']);
    expect(names('其他')).toEqual(['外来工具']);
    expect(
      pluginShelf({
        ...plugin('飞书', { packageKey: '@keeco/plugins/feishu', hostKey: 'feishu' }).pkg,
        purpose: 'content'
      })
    ).toBe('apps');
  });
});
