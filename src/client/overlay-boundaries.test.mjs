import pluginClientPaths from '../../scripts/lib/plugin-client-roots.cjs';
import postcss from 'postcss';
import selectorParser from 'postcss-selector-parser';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const root = path.dirname(fileURLToPath(import.meta.url));
const owners = new Set(['components/basic/Overlays.tsx', 'components/advanced/OverlayForms.tsx']);
const controls = new Set(['Modal', 'Drawer', 'ModalForm', 'DrawerForm', 'AnchoredPanel']);
const dimensions = new Set(['width', 'height', 'size', 'style', 'styles']);
function overrides(source) {
  const sf = ts.createSourceFile(
    'source.tsx',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const violations = [];
  function visit(node) {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      controls.has(node.tagName.getText(sf))
    ) {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const name = attr.name.getText(sf);
        if (dimensions.has(name)) violations.push(name);
        if (
          ['modalProps', 'drawerProps'].includes(name) &&
          ts.isJsxExpression(attr.initializer) &&
          ts.isObjectLiteralExpression(attr.initializer.expression)
        ) {
          for (const prop of attr.initializer.expression.properties) {
            if (prop.name && dimensions.has(prop.name.getText(sf).replace(/['"]/g, '')))
              violations.push(`${name}.${prop.name.getText(sf)}`);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return violations;
}
test('overlay guard catches dimensions, breakpoint calculations and nested form overrides', () => {
  for (const source of [
    '<Modal width={520}/>',
    '<Drawer size={screens.lg ? "50vw" : "100vw"}/>',
    '<Modal style={{width:640}}/>',
    '<ModalForm modalProps={{width:520}}/>'
  ])
    assert.ok(overrides(source).length);
  assert.deepEqual(overrides('<Modal overlaySize={preview ? "full" : "compact"}/>'), []);
});
async function walk(dir) {
  return (
    await Promise.all(
      (await readdir(dir, { withFileTypes: true })).map((e) =>
        e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]
      )
    )
  ).flat();
}
test('applications delegate all overlay sizing and layout to shared components', async () => {
  const violations = [];
  for (const dir of [
    'app',
    'admin',
    'shared',
    'components',
    ...pluginClientPaths.clientPluginRoots(root)
  ]) {
    for (const file of await walk(path.join(root, dir))) {
      // Owner keys are authored with forward slashes; normalize the platform
      // separators so the exemption matches on every host.
      const rel = path.relative(root, file).replaceAll('\\', '/');
      if (!file.endsWith('.tsx') || file.includes('.test.') || owners.has(rel)) continue;
      const source = await readFile(file, 'utf8');
      for (const reason of overrides(source)) violations.push(`${rel}: ${reason}`);
      const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
      for (const node of sf.statements) {
        if (
          !ts.isImportDeclaration(node) ||
          !node.importClause?.namedBindings ||
          !ts.isNamedImports(node.importClause.namedBindings)
        )
          continue;
        for (const spec of node.importClause.namedBindings.elements) {
          const name = spec.propertyName?.text ?? spec.name.text;
          if (
            (node.moduleSpecifier.text === 'antd' && ['Modal', 'Drawer', 'App'].includes(name)) ||
            (node.moduleSpecifier.text === '@ant-design/pro-components' &&
              ['ModalForm', 'DrawerForm'].includes(name))
          )
            violations.push(`${rel}: bypasses shared ${name}`);
        }
      }
    }
  }
  assert.deepEqual(violations, []);
});

test('host CSS cannot reintroduce fixed overlay geometry through a custom class', async () => {
  const files = (
    await Promise.all(
      ['app', 'admin', 'shared', ...pluginClientPaths.clientPluginRoots(root)].map((dir) =>
        walk(path.join(root, dir))
      )
    )
  ).flat();
  const classes = new Set();
  for (const file of files.filter((f) => f.endsWith('.tsx') && !f.includes('.test.'))) {
    const sf = ts.createSourceFile(
      file,
      await readFile(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true
    );
    function visit(node) {
      if (
        (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        controls.has(node.tagName.getText(sf))
      ) {
        const attr = node.attributes.properties.find(
          (a) => ts.isJsxAttribute(a) && a.name.text === 'className'
        );
        if (attr?.initializer && ts.isStringLiteral(attr.initializer))
          for (const c of attr.initializer.text.split(/\s+/)) classes.add(c);
      }
      ts.forEachChild(node, visit);
    }
    visit(sf);
  }
  const violations = [];
  for (const file of files.filter((f) => f.endsWith('.css'))) {
    postcss.parse(await readFile(file, 'utf8')).walkRules((rule) => {
      let target = false;
      selectorParser((root) => {
        for (const selector of root.nodes) {
          let subject = [];
          for (const node of selector.nodes)
            if (node.type === 'combinator') subject = [];
            else subject.push(node);
          if (subject.some((n) => n.type === 'class' && classes.has(n.value))) target = true;
        }
      }).processSync(rule.selector);
      if (target)
        rule.walkDecls((decl) => {
          if (
            /^(?:(?:min-|max-)?(?:width|height)|padding.*|margin.*|top|bottom|left|right|inset.*|overflow.*|position|transform)$/.test(
              decl.prop
            )
          )
            violations.push(
              `${path.relative(root, file)}: ${rule.selector} { ${decl.prop}: ${decl.value} }`
            );
        });
    });
  }
  assert.deepEqual(violations, []);
});
