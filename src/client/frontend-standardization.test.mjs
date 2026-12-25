import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const sourceRoots = [
  'admin',
  'app',
  'shared',
  '../../packages/plugins/src/libraries/console/client',
  ...['platform-console', 'tenant-console', 'console-ui'].map(
    (key) => '../../packages/plugins/src/modules/' + key + '/client'
  )
];

test('overlay width detector catches direct and indirect pixel values', () => {
  const cases = [
    ['const width = 520; <Drawer width={width} />;', true],
    ['<Modal width={editing ? 480 : 640} />;', true],
    ["const width = useResponsiveModalWidth('48vw'); <Modal width={width} />;", false],
    ['<Drawer width="72vw" />;', false],
    ['<Modal width="min(980px, 96vw)" />;', true]
  ];

  for (const [source, expected] of cases) {
    const sourceFile = ts.createSourceFile(
      'overlay.tsx',
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    assert.equal(fixedOverlayWidth(findWidthAttribute(sourceFile), sourceFile), expected, source);
  }
});

test('drawers and modals do not use fixed pixel widths', async () => {
  const files = (await Promise.all(sourceRoots.map((root) => walk(root))))
    .flat()
    .filter((file) => file.endsWith('.tsx'));
  const violations = [];

  for (const file of files) {
    const source = await readFile(file, 'utf8');
    const sourceFile = ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );

    const visit = (node) => {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
        const component = node.tagName.getText(sourceFile).split('.').at(-1);
        if (['Drawer', 'DrawerForm', 'Modal', 'ModalForm'].includes(component)) {
          const width = node.attributes.properties.find(
            (attribute) =>
              ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === 'width'
          );
          if (width && fixedOverlayWidth(width, sourceFile)) {
            const position = sourceFile.getLineAndCharacterOfPosition(width.getStart(sourceFile));
            violations.push(`${file}:${position.line + 1} ${width.getText(sourceFile)}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  assert.deepEqual(violations, []);
});

test('standardized pages avoid decorative hero treatments and fixed business layouts', async () => {
  const checks = [
    {
      file: '../../packages/plugins/src/modules/tenant-console/client/pages/tenant/UserManagementPage.css',
      patterns: [/(?:min-width|max-width|width):\s*(?:124|320)px/]
    },
    {
      file: '../../packages/plugins/src/libraries/console/client/pages/shared/analysis/analysis.css',
      patterns: [/width:\s*min\([^;]*px/]
    },
    {
      file: 'components/advanced/ModelCatalogForm.css',
      patterns: [
        [/grid-template-columns:\s*86px/, 'fixed price label column'],
        [/max-width:\s*(?:100|120)px/, 'fixed asset label width'],
        [/@media\s*\([^)]*(?:min|max)-width/, 'viewport-specific form layout']
      ]
    },
    {
      file: 'components/advanced/ModelCatalogForm.tsx',
      patterns: [/\b(?:width|minWidth|maxWidth):\s*[1-9]\d*/]
    }
  ];
  const violations = [];

  for (const check of checks) {
    const source = await readFile(check.file, 'utf8');
    for (const entry of check.patterns) {
      const [pattern, label] = Array.isArray(entry) ? entry : [entry, entry.source];
      if (pattern.test(source)) violations.push(`${check.file}: ${label}`);
    }
  }

  assert.deepEqual(violations, []);
});

function fixedOverlayWidth(attribute, sourceFile) {
  const initializer = attribute.initializer;
  if (!initializer) return false;
  if (ts.isStringLiteral(initializer)) {
    return fixedWidthText(initializer.text);
  }
  if (!ts.isJsxExpression(initializer) || !initializer.expression) return false;
  return expressionContainsFixedWidth(initializer.expression, sourceFile, new Set());
}

function expressionContainsFixedWidth(expression, sourceFile, visitedIdentifiers) {
  if (ts.isNumericLiteral(expression)) return true;
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) {
    return fixedWidthText(expression.text);
  }
  if (ts.isIdentifier(expression)) {
    if (/^[A-Z][A-Z0-9_]*$/.test(expression.text)) return true;
    if (visitedIdentifiers.has(expression.text)) return false;
    const initializer = findIdentifierInitializer(expression, sourceFile);
    if (!initializer) return false;
    visitedIdentifiers.add(expression.text);
    return expressionContainsFixedWidth(initializer, sourceFile, visitedIdentifiers);
  }
  if (ts.isConditionalExpression(expression)) {
    return (
      expressionContainsFixedWidth(expression.whenTrue, sourceFile, new Set(visitedIdentifiers)) ||
      expressionContainsFixedWidth(expression.whenFalse, sourceFile, new Set(visitedIdentifiers))
    );
  }

  let fixed = false;
  ts.forEachChild(expression, (child) => {
    if (!fixed) {
      fixed = expressionContainsFixedWidth(child, sourceFile, new Set(visitedIdentifiers));
    }
  });
  return fixed;
}

function findIdentifierInitializer(identifier, sourceFile) {
  let nearest;
  const identifierPosition = identifier.getStart(sourceFile);
  const visit = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === identifier.text &&
      node.initializer &&
      node.getStart(sourceFile) < identifierPosition &&
      (!nearest || node.getStart(sourceFile) > nearest.getStart(sourceFile))
    ) {
      nearest = node;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return nearest?.initializer;
}

function fixedWidthText(value) {
  return /(?:px|\b(?:min|max|clamp)\s*\()/.test(value);
}

function findWidthAttribute(sourceFile) {
  let match;
  const visit = (node) => {
    if (match) return;
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      match = node.attributes.properties.find(
        (attribute) =>
          ts.isJsxAttribute(attribute) && attribute.name.getText(sourceFile) === 'width'
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  assert.ok(match);
  return match;
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(file)));
    else files.push(file);
  }
  return files;
}
