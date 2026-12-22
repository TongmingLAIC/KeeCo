import pluginClientPaths from '../../scripts/lib/plugin-client-roots.cjs';
import controlAudit from '../../scripts/audit/control-overrides.cjs';
import { syncProductBrand } from '../../scripts/sync-product-brand.mjs';
import assert from 'node:assert/strict';
import { readFile, readdir, mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import postcss from 'postcss';

const root = path.dirname(fileURLToPath(import.meta.url));
async function walk(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  return (
    await Promise.all(
      entries.map((e) =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]
      )
    )
  ).flat();
}
test('public and plugin brand assets match the originals', () => {
  assert.deepEqual(syncProductBrand(), [], 'Run node scripts/sync-product-brand.mjs');
});

test('each shared brand asset has one named export', async () => {
  const logos = path.join(root, 'shared/assets/logos');
  const index = await readFile(path.join(logos, 'index.ts'), 'utf8');
  const exports = [
    ...index.matchAll(
      /export\s*\{\s*default as \w+\s*\}\s*from ['"]\.\/([^'"]+\.(?:svg|png|webp))['"]/g
    )
  ].map(([, asset]) => asset);
  const assets = (await walk(logos))
    .filter((file) => /\.(svg|png|webp)$/.test(file))
    .map((file) => path.relative(logos, file).split(path.sep).join('/'));
  assert.deepEqual(exports.sort(), assets.sort());
});

test('KeeCo component entry points own UI dependencies and styling', async () => {
  const violations = [];
  const composerClasses = new Set(
    [
      ...(
        await readFile(path.join(root, 'components/advanced/AgentInputComposer.css'), 'utf8')
      ).matchAll(/\.(agent-home-[\w-]+)/g)
    ].map((match) => match[1])
  );
  for (const tree of [
    'app',
    'admin',
    'shared',
    'components',
    ...pluginClientPaths.clientPluginRoots(root)
  ])
    for (const file of await walk(path.join(root, tree))) {
      if (!/\.(tsx?|css)$/.test(file) || file.includes('.test.')) continue;
      const source = await readFile(file, 'utf8'),
        // Route rules compare forward-slash prefixes; normalize per host.
        rel = path.relative(root, file).replaceAll('\\', '/');
      if (tree !== 'components' && /window\.(confirm|alert|prompt)\s*\(/.test(source))
        violations.push(`${rel}: native browser dialog bypasses shared overlays`);
      if (tree !== 'components' && /navigator\.clipboard|document\.execCommand\s*\(/.test(source))
        violations.push(`${rel}: clipboard interactions must use the shared copy control/helper`);
      if (source.includes('@tlaic/shared')) violations.push(`${rel}: legacy shared alias`);
      if (
        !rel.startsWith('shared/assets/logos/') &&
        /['"(][@./\w-]*assets\/logos\/[\w./-]+\.(svg|png|webp)\b/.test(source)
      )
        violations.push(`${rel}: import brand artwork from @keeco/shared/assets/logos`);
      if (
        rel !== 'shared/productBrand.ts' &&
        /['"(](?:[@./\w-]*assets\/|\/)(?:keeco-logo|logo)(?:-light|-dark|-mark)?\.(svg|png)\b/.test(
          source
        )
      )
        violations.push(`${rel}: import KeeCo artwork from @keeco/shared/productBrand`);
      if (file.endsWith('.css')) {
        if (tree === 'components') continue;
        postcss.parse(source).walkRules((rule) => {
          if (
            /\.ant-|\.semi-|\.cm-|\.gedit-m-prompt-editor|\.agent-(?:composer|input-composer)|\.tm-search-input|\.system-window-controls|\.desktop-(?:application-(?:dock|window)|window-)/.test(
              rule.selector
            ) ||
            [...rule.selector.matchAll(/\.(agent-home-[\w-]+)/g)].some((match) =>
              composerClasses.has(match[1])
            )
          )
            violations.push(`${rel}: component selector ${rule.selector}`);
        });
        continue;
      }
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      function check(n) {
        if (ts.isJsxAttribute(n) && n.name.getText(sf) === 'onConfirm') {
          function inspectConfirmation(child) {
            if (ts.isVoidExpression(child))
              violations.push(`${rel}: confirmation must return or await asynchronous work`);
            ts.forEachChild(child, inspectConfirmation);
          }
          inspectConfirmation(n);
        }
        const spec =
          ts.isImportDeclaration(n) || ts.isExportDeclaration(n)
            ? n.moduleSpecifier?.text
            : undefined;
        if (spec) {
          if (
            tree !== 'components' &&
            (spec === 'antd' ||
              spec.startsWith('antd/') ||
              spec === '@ant-design/pro-components' ||
              spec.startsWith('@a2ui/lit') ||
              spec.startsWith('echarts/') ||
              spec.startsWith('@monaco-editor/react') ||
              spec.startsWith('@douyinfe/semi-ui'))
          )
            violations.push(`${rel}: import shared basic/advanced instead of ${spec}`);
          if (
            tree !== 'components' &&
            spec === '@flowgram.ai/form-materials' &&
            ts.isImportDeclaration(n)
          ) {
            const bindings = n.importClause?.namedBindings;
            if (bindings && ts.isNamedImports(bindings))
              for (const item of bindings.elements)
                if (
                  ['VariableSelector', 'PromptEditor', 'JsonCodeEditor'].includes(
                    (item.propertyName ?? item.name).text
                  )
                )
                  violations.push(`${rel}: use shared WorkflowFields for ${item.name.text}`);
          }
          if (tree === 'components' && spec.startsWith('.')) {
            const target = path
              .relative(root, path.resolve(path.dirname(file), spec))
              .replaceAll('\\', '/');
            if (/^(app|admin)\//.test(target))
              violations.push(`${rel}: reverse dependency ${spec}`);
            if (rel.startsWith('components/basic/') && target.startsWith('components/advanced/'))
              violations.push(`${rel}: basic depends on advanced`);
          }
          if (rel.startsWith('components/basic/') && spec.startsWith('@keeco/components/advanced'))
            violations.push(`${rel}: basic depends on advanced`);
        }
        if (tree !== 'components' && (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n))) {
          const tag = n.tagName.getText(sf);
          if (
            tag === 'ConfigProvider' &&
            n.attributes.properties.some(
              (a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'button'
            )
          )
            violations.push(`${rel}: button appearance defaults belong in ComponentsProvider`);
          if (
            /^[a-z]/.test(tag) &&
            n.attributes.properties.some(
              (a) =>
                ts.isJsxAttribute(a) &&
                a.name.getText(sf) === 'role' &&
                a.initializer &&
                ts.isStringLiteral(a.initializer) &&
                ([
                  'button',
                  'slider',
                  'switch',
                  'checkbox',
                  'radio',
                  'tab',
                  'combobox',
                  'textbox',
                  'searchbox',
                  'menuitem',
                  'dialog'
                ].includes(a.initializer.text) ||
                  (a.initializer.text === 'separator' &&
                    n.attributes.properties.some(
                      (attribute) =>
                        ts.isJsxAttribute(attribute) && attribute.name.getText(sf) === 'tabIndex'
                    )))
            )
          )
            violations.push(`${rel}: interactive DOM role belongs in a shared control`);
          if (['button', 'input', 'textarea', 'select', 'details', 'summary'].includes(tag))
            violations.push(`${rel}: native ${tag} bypasses shared controls`);
          if (
            n.attributes.properties.some(
              (attribute) =>
                ts.isJsxAttribute(attribute) &&
                attribute.name.getText(sf) === 'role' &&
                attribute.initializer &&
                ts.isStringLiteral(attribute.initializer) &&
                attribute.initializer.text === 'radio'
            )
          )
            violations.push(`${rel}: use Radio/ChoiceCard instead of a button with role=radio`);
          if (
            tag === 'a' &&
            !n.attributes.properties.some(
              (a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'href'
            )
          )
            violations.push(`${rel}: action without href must use a shared Button`);
          if (
            tag === 'Input' &&
            n.attributes.properties.some(
              (a) =>
                ts.isJsxAttribute(a) &&
                a.name.getText(sf) === 'placeholder' &&
                /搜索|筛选/.test(a.getText(sf))
            )
          )
            violations.push(`${rel}: use UnifiedSearchInput for standalone search fields`);
          if (
            n.attributes.properties.some(
              (a) => ts.isJsxAttribute(a) && a.name.getText(sf) === 'contentEditable'
            )
          )
            violations.push(`${rel}: editable DOM belongs in a shared editor`);
          if (tag === 'SaveButton') {
            // `variant` is the library's supported action hierarchy contract:
            // form submission may be solid; callers still cannot style the control.
            for (const attr of n.attributes.properties) {
              if (
                ts.isJsxAttribute(attr) &&
                ['type', 'color', 'style', 'styles', 'className'].includes(attr.name.getText(sf))
              )
                violations.push(`${rel}: SaveButton appearance override ${attr.name.getText(sf)}`);
            }
          }
        }
        ts.forEachChild(n, check);
      }
      check(sf);
    }
  assert.deepEqual(violations, []);
});

test('host control appearance cannot bypass the component library through aliases', () => {
  assert.deepEqual(controlAudit.findControlOverrides(root), []);
});

test('appearance audit follows nested positive selectors without treating exclusions as controls', async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'keeco-control-selectors-'));
  try {
    await Promise.all(
      ['app', 'admin', 'features', 'shared'].map((dir) => mkdir(path.join(fixture, dir)))
    );
    await writeFile(
      path.join(fixture, 'app', 'Example.tsx'),
      `
      import { Button as Action, Card } from '@keeco/components/basic';
      import { CatalogItem as Entry } from '@keeco/components/advanced';
      export const Example = () => <><Action className="example-save" /><Card className="example-card" /><Entry className="example-entry" /></>;
    `
    );
    await writeFile(
      path.join(fixture, 'app', 'Example.css'),
      `
      .page :is(.example-save, .content):hover { background: purple; }
      .page :where(:is(.example-save), .other) { color: white; }
      .example-card { border: 0; }
      .page [role='tab'] { padding: 6px; }
      .content:not(.example-save) { background: white; }
      .example-save span { font-weight: 600; }
      .example-entry { background: purple; }
      .page .catalog-item__icon { border-radius: 0; }
      .page .keeco-input { background: orange; }
      .page .keeco-select { width: 100%; }
    `
    );
    const violations = controlAudit.findControlOverrides(fixture);
    assert.equal(violations.length, 7);
    assert.ok(violations.some((message) => message.includes('.keeco-input')));
    assert.ok(violations.some((message) => message.includes('background: purple')));
    assert.ok(violations.some((message) => message.includes(':where(:is(')));
    assert.ok(violations.some((message) => message.includes('.example-card')));
    assert.ok(violations.some((message) => message.includes("[role='tab']")));
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
