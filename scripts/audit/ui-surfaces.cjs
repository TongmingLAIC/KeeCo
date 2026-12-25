const { collectCapabilities } = require('../plugin-capabilities.mjs');
const { clientPluginRoots } = require('../lib/plugin-client-roots.cjs');
/** Read-only source inventory. No application effects, network or database access.
 * Routes are evaluated with inert React/router/component imports; UI is never mounted.
 * Counts describe registrations and source sites, not browser acceptance results.
 */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '../..');
const client = path.join(root, 'src/client');
const rel = (f) => path.relative(root, f).split(path.sep).join('/');
const walk = (d) =>
  fs
    .readdirSync(d, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const files = ['app', 'admin', 'shared', 'components', ...clientPluginRoots(client)]
  .flatMap((d) => walk(path.join(client, d)))
  .filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !/\.(test|spec)\./.test(f));
const pluginExports = JSON.parse(
  fs.readFileSync(path.join(root, 'packages/plugins/package.json'), 'utf8')
).exports;
const capabilities = collectCapabilities(
  fs
    .globSync('packages/plugins/src/modules/**/capabilities/*.ts', {
      cwd: root,
      exclude: ['**/node_modules/**', '**/dist/**']
    })
    .map((file) => file.split(path.sep).join('/'))
);
const resolve = (from, spec) => {
  if (spec.startsWith('@keeco/capabilities/')) {
    const entry = capabilities.get('client/' + spec.slice('@keeco/capabilities/'.length));
    return entry ? path.join(root, entry.files[0]) : null;
  }
  const browserExport = spec.startsWith('@keeco/plugins/')
    ? pluginExports['.' + spec.slice('@keeco/plugins'.length)]?.browser
    : undefined;
  const base = browserExport
    ? path.resolve(root, 'packages/plugins', browserExport)
    : spec.startsWith('.')
      ? path.resolve(path.dirname(from), spec)
      : spec.startsWith('@keeco/components')
        ? path.join(client, 'components', spec.slice('@keeco/components'.length))
        : spec.startsWith('@keeco/features/')
          ? path.join(client, 'features', spec.slice('@keeco/features/'.length))
          : spec.startsWith('@keeco/shared')
            ? path.join(client, 'shared', spec.slice('@keeco/shared'.length))
            : null;
  return (
    base &&
    [base, ...['.ts', '.tsx', '.js', '/index.ts', '/index.tsx'].map((s) => base + s)].find(
      (f) => fs.existsSync(f) && fs.statSync(f).isFile()
    )
  );
};
const allowed = new Set([
  'app/routes.tsx',
  'admin/routes.tsx',
  'app/plugins/consoleMounts.ts',
  'app/plugins/pageRoutes.tsx',
  'app/plugins/workspaceApplications.ts',
  'shared/pluginUI/discovery.ts',
  'app/session/preloadSessionRoute.tsx',
  '../../packages/plugins/src/modules/platform-console/client/routes.tsx',
  '../../packages/plugins/src/modules/tenant-console/client/routes.tsx',
  'app/settings/profileRoutes.tsx',
  'app/workspace/applications.tsx',
  'shared/applications/catalog.ts',
  'app/workspace/menu/registry.ts',
  '../../packages/plugins/src/libraries/console/client/iconNames.ts',
  '../../packages/plugins/src/modules/platform-console/client/applications.ts',
  '../../packages/plugins/src/modules/tenant-console/client/applications.ts',
  'shared/menu/marketRoutes.ts'
]);
const declarations = files.filter((file) =>
  /^packages\/plugins\/src\/modules\/.+\/client\/(?:capabilities|contributions)\/[^/]+\.ts$/.test(
    rel(file)
  )
);
function contributionFiles(file, pattern) {
  const target = path.resolve(path.dirname(file), pattern);
  return declarations.filter((entry) => path.matchesGlob(entry, target));
}

const cache = new Map();
const loaderSources = new WeakMap();
function lazySource(factory, file) {
  const source = factory.toString();
  const specifier = /require\(["']([^"']+)/.exec(source)?.[1];
  const member = /default:\s*\([^}]+\)\.(\w+)/.exec(source)?.[1];
  return {
    uiName: member ?? specifier?.split('/').at(-1),
    uiSource: specifier && resolve(loaderSources.get(factory) ?? file, specifier)
  };
}

function stub(file) {
  return new Proxy(
    {},
    {
      get(_, key) {
        if (key === '__esModule') return true;
        const fn = () => undefined;
        fn.uiSource = file;
        fn.uiName = String(key === 'default' ? path.basename(file).replace(/\.[^.]+$/, '') : key);
        fn.Provider = { uiSource: file, uiName: fn.uiName + '.Provider' };
        return fn;
      }
    }
  );
}
function load(file) {
  if (cache.has(file)) return cache.get(file).exports;
  const module = { exports: {} };
  cache.set(file, module);
  const source = fs
    .readFileSync(file, 'utf8')
    .replaceAll('import.meta.env.DEV', 'false')
    .replaceAll('import.meta.glob', 'contributionGlob');
  // Only evaluate route metadata. Lazy imports retain their declaring directory without loading the page.
  function contributionGlob(pattern, options) {
    if (
      !options?.eager ||
      options.import !== 'default' ||
      !/\/client\/contributions\/(?:route\.[\w-]+|console\.mount)\.ts$/.test(pattern)
    )
      throw new Error('Unsupported route inventory glob: ' + pattern);
    return Object.fromEntries(
      contributionFiles(file, pattern).map((entry) => {
        const declaration = load(entry).default;
        for (const item of [declaration.value].flat()) {
          const factory = typeof item === 'function' ? item : item?.load;
          if (typeof factory === 'function') loaderSources.set(factory, entry);
        }
        return [path.relative(path.dirname(file), entry).split(path.sep).join('/'), declaration];
      })
    );
  }
  const code = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX
    }
  }).outputText;
  const jsx = (type, props) => ({ type, props: props || {} });
  const requireSource = (spec) => {
    if (spec === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
    if (spec === 'react')
      return {
        lazy: (factory) => lazySource(factory, file),
        useEffect() {}
      };
    if (spec === 'react-router-dom')
      return {
        ...stub(spec),
        createBrowserRouter: (routes) => routes,
        Navigate: { uiName: 'Navigate' }
      };
    const target = resolve(file, spec);
    const ownIdentity =
      declarations.includes(file) &&
      target === path.resolve(path.dirname(file), '../../identity.ts');
    if (
      target &&
      (ownIdentity || allowed.has(path.relative(client, target).split(path.sep).join('/')))
    ) {
      const imports = load(target);
      if (target === path.join(client, 'app/session/preloadSessionRoute.tsx'))
        return {
          ...imports,
          workspacePage: (factory) => ({ Component: lazySource(factory, file) })
        };
      return imports;
    }
    return stub(target || spec);
  };
  vm.runInNewContext(
    code,
    {
      exports: module.exports,
      module,
      require: requireSource,
      contributionGlob,
      window: { location: { pathname: '/' } }
    },
    { filename: file, timeout: 5000 }
  );
  for (const value of Object.values(module.exports))
    if (typeof value === 'function' && !loaderSources.has(value)) loaderSources.set(value, file);
  return module.exports;
}
const app = load(path.join(client, 'app/routes.tsx'));
const menus = load(path.join(client, 'app/workspace/menu/test/fixtures.ts')).testRegistry;
const consoles = ['platform', 'tenant'].map((scope) => {
  const dir = path.join(root, 'packages/plugins/src/modules', scope + '-console', 'client');
  const factory = load(path.join(dir, 'routes.tsx'));
  return {
    dir,
    ...(scope === 'platform'
      ? factory.createPlatformConsoleRoutes()
      : factory.createTenantConsoleRoutes())
  };
});
const desktop = load(path.join(client, 'app/workspace/applications.tsx'));
const catalog = load(path.join(client, 'shared/applications/catalog.ts')).applicationCatalog;
const elementInfo = (element) => {
  if (!element || typeof element !== 'object') return [];
  const type = element.type;
  return [
    {
      component: type?.uiName || type?.name || type,
      source: type?.uiSource && rel(type.uiSource),
      props: Object.fromEntries(
        Object.entries(element.props || {}).filter(
          ([k, v]) =>
            k !== 'children' && (v == null || ['string', 'number', 'boolean'].includes(typeof v))
        )
      )
    },
    ...[element.props?.children].flat(Infinity).flatMap(elementInfo)
  ];
};
const routeMap = new Map();
function routes(entries, parent = '') {
  for (const route of entries) {
    const full =
      route.path == null
        ? parent
        : route.path.startsWith('/')
          ? route.path
          : `${parent}/${route.path}`.replaceAll('//', '/');
    if (route.path != null || route.index) {
      const elements = elementInfo(route.element);
      const redirect = elements.some((e) => /Navigate|Redirect/.test(e.component || ''));
      const key = `${full}:${route.children ? 'shell' : 'leaf'}`;
      if (!routeMap.has(key)) {
        routeMap.set(key, {
          path: full,
          kind: route.children ? 'shell' : redirect ? 'redirect' : 'page',
          elements
        });
      }
    }
    if (route.children) routes(route.children, full);
  }
}
routes(app.router);
for (const { paths, element, pages } of consoles) {
  routes(paths.map((path) => ({ path, element, children: pages })));
}
const native = [],
  overlays = [],
  thirdParty = [],
  inline = [],
  sections = [],
  graph = new Map();
for (const file of files) {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const imports = [];
  const record = (n) => ({
    file: rel(file),
    line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1
  });
  function visit(n) {
    if (
      (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) &&
      n.moduleSpecifier &&
      ts.isStringLiteral(n.moduleSpecifier)
    ) {
      const spec = n.moduleSpecifier.text;
      const target = resolve(file, spec);
      if (target && !n.importClause?.isTypeOnly && !n.isTypeOnly) imports.push(target);
      if (
        /^(antd(?:\/|$)|@ant-design\/pro-components|@douyinfe\/semi-ui|antd-img-crop|@monaco-editor\/react|@flowgram\.ai\/|@a2ui\/)/.test(
          spec
        )
      )
        thirdParty.push({
          ...record(n),
          spec,
          typeOnly: Boolean(n.importClause?.isTypeOnly || n.isTypeOnly)
        });
    }
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      ts.isStringLiteral(n.arguments[0])
    ) {
      const target = resolve(file, n.arguments[0].text);
      if (target) imports.push(target);
    }
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === 'glob' &&
      n.expression.expression.getText(sf) === 'import.meta' &&
      n.arguments.length &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      /\/client\/(?:capabilities|contributions)\//.test(n.arguments[0].text)
    ) {
      imports.push(...contributionFiles(file, n.arguments[0].text));
    }
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(sf);
      const attrs = Object.fromEntries(
        n.attributes.properties
          .filter(ts.isJsxAttribute)
          .map((a) => [a.name.getText(sf), a.initializer?.getText(sf) || 'true'])
      );
      if (['button', 'input', 'textarea', 'select', 'details', 'summary'].includes(tag))
        native.push({ ...record(n), tag, attrs });
      if (
        /Modal|Drawer|Dialog|Popconfirm|Popover|AnchoredPanel|SlideShow|AdaptiveFormPanel|Confirmation|ConfirmActionButton|HighImpactActionButton/.test(
          tag
        )
      )
        overlays.push({ ...record(n), tag, attrs });
      if (/^(Tabs|Segmented|SettingsTabs|ResourceCatalogNav)$/.test(tag))
        sections.push({ ...record(n), tag, attrs });
      if (
        /Button$|^(Input|Select|TextArea|Switch|Checkbox|InputNumber|Radio|DatePicker)(\.|$)/.test(
          tag
        ) &&
        (attrs.style || attrs.styles)
      )
        inline.push({ ...record(n), tag, attrs });
    }
    if (
      ts.isCallExpression(n) &&
      /\.(confirm|info|warning|error|success)$/.test(n.expression.getText(sf)) &&
      /modal/i.test(n.expression.getText(sf))
    )
      overlays.push({
        ...record(n),
        tag: n.expression.getText(sf),
        attrs:
          n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])
            ? Object.fromEntries(
                n.arguments[0].properties
                  .filter(ts.isPropertyAssignment)
                  .map((p) => [p.name.getText(sf), p.initializer.getText(sf)])
              )
            : {}
      });
    ts.forEachChild(n, visit);
  }
  visit(sf);
  graph.set(file, imports);
}
const routeRows = [...routeMap.values()].sort((a, b) => a.path.localeCompare(b.path));
function reachable(entry) {
  const seen = new Set(),
    stack = [entry];
  while (stack.length) {
    const f = stack.pop();
    if (seen.has(f)) continue;
    seen.add(f);
    stack.push(...(graph.get(f) || []));
  }
  return seen;
}
const reached = reachable(path.join(client, 'app/main.tsx'));
for (const { dir } of consoles) {
  for (const file of reachable(path.join(dir, 'entry.tsx'))) reached.add(file);
}
const pageCandidates = files.filter((f) => /(?:Page|Layout|Window)\.tsx$/.test(f));
const unlinked = pageCandidates.filter((f) => !reached.has(f)).map(rel);
const registry = menus.menuApplications.map((a) => ({
  id: a.id,
  name: a.name,
  scope: a.scope,
  pages: a.pages.map((p) => ({
    ...p,
    href:
      a.scope === 'personal'
        ? p.path
        : `/${a.scope === 'platform' ? 'center' : 'tenant'}${p.path ? '/' + p.path : ''}`
  }))
}));
const grouped = new Set(menus.menuGroups.flatMap((g) => g.applicationIds));
const summary = {
  catalogIdentities: Object.keys(catalog).length,
  desktopRegistrations: desktop.desktopApplications.length,
  managementRegistrations: registry.length,
  allWindowRegistrations: desktop.desktopApplications.length + registry.length,
  launcherGroupedRegistrations: grouped.size,
  menuPages: registry.reduce((n, a) => n + a.pages.length, 0),
  menuDetails: registry.reduce(
    (n, a) => n + a.pages.reduce((m, p) => m + (p.details?.length || 0), 0),
    0
  ),
  routes: Object.fromEntries(
    ['page', 'redirect', 'shell'].map((kind) => [
      kind,
      routeRows.filter((r) => r.kind === kind).length
    ])
  ),
  overlayCallSites: overlays.length,
  tabCallSites: sections.length,
  nativeControlSites: native.length,
  inlineControlStyleSites: inline.length,
  unlinkedPageCandidates: unlinked.length
};
const report = {
  summary,
  caveats: [
    '注册数不等于当前用户授权后可见数。',
    '路由按 URL 模式和是否容器去重；同一组件的不同页面保留，不按组件名合并。',
    'page 指具有非跳转路由元素的入口，包含待接通页面和认证处理页，不表示业务可用或已验收。',
    '弹窗统计为源码调用点，包括组件封装及内嵌调用；不是独立弹窗数量。',
    '导入图不等于渲染图：barrel 导出会高估可达性；未连接项需要人工核对，不能直接删除。',
    '查询参数、条件渲染、编辑状态、动态标签页需逐项补充运行验证。全部明暗主题和移动端状态均未由本扫描验收。'
  ],
  registry,
  desktop: desktop.desktopApplications.map(({ id, name, href }) => ({
    id,
    name,
    href,
    grouped: grouped.has(id)
  })),
  catalog: Object.entries(catalog).map(([id, { name, href }]) => ({ id, name, href })),
  routes: routeRows,
  overlays,
  sections,
  native,
  inline,
  thirdParty,
  unlinked
};
const out = path.resolve(root, process.argv[2] || '.local/control-audit/surfaces.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
console.log(`Inventory: ${rel(out)}`);
// Fail instead of silently publishing an inventory with missing registered routes.
for (const application of registry)
  for (const page of application.pages) {
    for (const href of [
      page.href,
      ...(page.details || []).map(
        (p) => `${application.scope === 'platform' ? '/center' : '/tenant'}/${p}`
      )
    ]) {
      if (!routeRows.some((r) => r.path === href))
        throw new Error(`Registered page has no route: ${href}`);
    }
  }
if (
  new Set([...desktop.desktopApplications, ...registry].map((a) => a.id)).size !==
  summary.allWindowRegistrations
)
  throw new Error('Duplicate application ID');
const mdIndex = process.argv.indexOf('--markdown');
if (mdIndex >= 0) {
  const mdPath = path.resolve(root, process.argv[mdIndex + 1]);
  const link = (f, line) =>
    `[${f}${line ? ':' + line : ''}](${path.relative(path.dirname(mdPath), path.join(root, f))}${line ? '#L' + line : ''})`;
  const table = (headers, rows) =>
    [
      '| ' + headers.join(' | ') + ' |',
      '| ' + headers.map(() => '---').join(' | ') + ' |',
      ...rows.map(
        (row) =>
          '| ' +
          row
            .map((v) =>
              String(v ?? '')
                .replaceAll('|', '\\|')
                .replaceAll('\n', ' ')
            )
            .join(' | ') +
          ' |'
      )
    ].join('\n');
  const scopeCounts = (scope) =>
    registry.filter((a) => a.scope === scope).reduce((n, a) => n + a.pages.length, 0);
  const lines = [
    '# KeeCo 应用与页面清单（源码核对）',
    '',
    '清单读取应用注册表、浏览器路由和生产源码调用点。浏览器验收需要在对应账号、宿主和设备上运行。',
    '',
    '复现：`node scripts/audit/ui-surfaces.cjs .local/control-audit/surfaces.json --markdown .local/control-audit/surfaces.md`。脚本只读源码，不启动应用、不访问数据库。JSON 包含完整控件、内联样式和外部 UI 依赖位置。',
    '',
    '## 统计口径',
    '',
    table(
      ['对象', '数量', '含义'],
      [
        [
          '应用名称目录',
          summary.catalogIdentities,
          '包括桌面、搜索、分类标识，不能作为独立应用数量'
        ],
        ['桌面普通应用注册', summary.desktopRegistrations, '包含“全部应用”这一入口窗口'],
        ['管理和个人应用注册', summary.managementRegistrations, '按菜单注册表中的应用 ID 计数'],
        [
          '窗口应用注册合计',
          summary.allWindowRegistrations,
          '普通应用 + 管理和个人应用；不是当前账号可见数'
        ],
        [
          '全部应用目录分组引用',
          summary.launcherGroupedRegistrations,
          '“全部应用”窗口自身不列入分组'
        ],
        [
          '菜单主页',
          summary.menuPages,
          `平台 ${scopeCounts('platform')}、控制台 ${scopeCounts('tenant')}、个人 ${scopeCounts('personal')}；不包含普通应用路由`
        ],
        ['菜单声明详情/编辑入口', summary.menuDetails, '追加到菜单主页下，不另算应用'],
        [
          '路由渲染入口',
          summary.routes.page,
          '按 URL 模式去重；含认证、别名、待接通及组件内部跳转，不能声称都是独立业务页面'
        ],
        [
          '显式跳转路由',
          summary.routes.redirect,
          '依据路由元素 Navigate/Redirect；组件内部跳转另行核对'
        ],
        ['嵌套路由容器', summary.routes.shell, '不重复计为页面'],
        [
          '弹窗/抽屉/浮层调用点',
          summary.overlayCallSites,
          '包含包装器、复用和静态 modal 调用；不是独立弹窗总数'
        ],
        ['标签页/分段导航调用点', summary.tabCallSites, '动态子页面需继续逐项展开'],
        [
          '原生控件调用点',
          summary.nativeControlSites,
          '包含基础库自身合法实现，必须按来源和用途逐项分类'
        ],
        [
          '控件内联样式调用点',
          summary.inlineControlStyleSites,
          '待区分布局与视觉覆盖，不能直接当作全部违规'
        ],
        [
          '入口导入图未连接的页面/容器候选',
          summary.unlinkedPageCandidates,
          '不是删除清单；核对其他入口、兼容与保留用途'
        ]
      ]
    ),
    '',
    '菜单主页仅涵盖管理与个人菜单。应用商店分类、设置分区、会话侧栏、编辑器及弹窗需要单独验收。',
    '',
    '## 普通应用注册',
    '',
    table(
      ['ID', '名称', '默认入口', '列入目录分组'],
      report.desktop.map((a) => [a.id, a.name, a.href, a.grouped ? '是' : '否'])
    ),
    '',
    '## 管理与个人应用 → 页面',
    '',
    table(
      ['应用', '页面', 'URL', '详情/编辑路径', '注册表 pending'],
      registry.flatMap((a) =>
        a.pages.map((p) => [
          `${a.id} · ${a.name}`,
          p.label,
          p.href,
          (p.details || []).join(', '),
          p.pending ? '是' : '否'
        ])
      )
    ),
    '',
    'pending 仅记录注册表值，不代表源码是否存在，也不代表 API 或浏览器验收结果。',
    '',
    '## 全部路由入口',
    '',
    '表中列出同一路径首次展开的路由元素。`AssetConversionPage` 内部执行兼容跳转；`CenterLandingPage` 按权限选择内容或跳转；因此不能把路由行数当作独立页面数。',
    '',
    table(
      ['路径', '类别', '路由元素', '来源'],
      routeRows.map((r) => [
        r.path,
        r.kind,
        r.elements.map((e) => e.component).join(' → '),
        [...new Set(r.elements.filter((e) => e.source).map((e) => link(e.source)))].join('<br>')
      ])
    ),
    '',
    '## 无独立路由的交互入口',
    '',
    '以下是静态调用点，需要回到调用页面记录打开条件、控件来源、明暗主题、320/390px 与桌面验收证据。检索包含 Modal/Drawer/Dialog/Popover/Popconfirm 和 modal 静态调用；自定义 overlay、portal、条件面板仍须结合页面运行核对，不能凭此表声称弹窗已穷尽。',
    '',
    table(
      ['组件/调用', '标题/入口', '显示条件', '位置'],
      overlays.map((o) => [
        o.tag,
        (o.attrs.title || o.attrs.confirmTitle || o.attrs['aria-label'] || '由宿主传入')
          .replace(/\s+/g, ' ')
          .slice(0, 140),
        (o.attrs.open || o.attrs.visible || '触发式/条件挂载').replace(/\s+/g, ' ').slice(0, 100),
        link(o.file, o.line)
      ])
    ),
    '',
    '## 标签页与分段导航',
    '',
    table(
      ['组件', '位置'],
      sections.map((o) => [o.tag, link(o.file, o.line)])
    ),
    '',
    '## 未连接的页面/容器候选',
    '',
    ...unlinked.map((f) => `- ${link(f)}`),
    '',
    '从应用和控制台入口追踪静态导入、动态 import、re-export 与插件声明的 glob 匹配结果。聚合导出会高估可达性，运行时加载情况需另行验证。',
    '',
    '## 限制',
    '',
    ...report.caveats.map((c) => '- ' + c),
    ''
  ];
  fs.mkdirSync(path.dirname(mdPath), { recursive: true });
  fs.writeFileSync(mdPath, lines.join('\n'));
  console.log(`Review: ${rel(mdPath)}`);
}
