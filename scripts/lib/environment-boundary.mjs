import ts from 'typescript';

// Operating-system process inputs are not KeeCo service configuration. Keep
// this vocabulary closed: tokens, proxy routing and business settings belong
// to validated configuration or trusted ports, never ambient environment.
const HOST_PROCESS_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'SystemDrive',
  'WINDIR',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
  'COMSPEC',
  'PATHEXT',
  'XDG_CONFIG_HOME',
  'APPIMAGE',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM'
]);

const LINUX_SHARE_SESSION_KEYS = new Set([
  'DISPLAY',
  'XAUTHORITY',
  'WAYLAND_DISPLAY',
  'XDG_RUNTIME_DIR',
  'XDG_CURRENT_DESKTOP',
  'DBUS_SESSION_BUS_ADDRESS'
]);

const member = (node) =>
  ts.isPropertyAccessExpression(node)
    ? node.name.text
    : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)
      ? node.argumentExpression.text
      : null;

export function hasServiceEnvironmentAccess(source, relativeFile) {
  const processes = new Set(['process']);
  let violation = false;
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !['node:process', 'process'].includes(statement.moduleSpecifier.text)
    )
      continue;
    if (statement.importClause?.name) processes.add(statement.importClause.name.text);
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) processes.add(bindings.name.text);
    if (
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.some((entry) => (entry.propertyName ?? entry.name).text === 'env')
    )
      violation = true;
  }
  const isProcess = (node) =>
    (ts.isIdentifier(node) && processes.has(node.text)) ||
    (ts.isPropertyAccessExpression(node) &&
      node.expression.getText(source) === 'globalThis' &&
      node.name.text === 'process');
  const visit = (node) => {
    if (
      member(node) === 'env' &&
      (isProcess(node.expression) || node.expression.getText(source) === 'import.meta')
    ) {
      const access = node.parent;
      const key = member(access);
      const parent = access.parent;
      const writing =
        (ts.isBinaryExpression(parent) &&
          parent.left === access &&
          parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
        ts.isDeleteExpression(parent) ||
        ts.isPostfixUnaryExpression(parent) ||
        ts.isPrefixUnaryExpression(parent);
      // Claude Desktop launches this standalone stdio client with its per-grant credential.
      // Service processes must never accept that credential from their environment.
      const desktopClientToken =
        relativeFile === 'apps/api/src/mcp-desktop-stdio.ts' && key === 'KEECO_MCP_TOKEN';
      const linuxShareSession =
        relativeFile === 'apps/desktop/src/system-share.ts' && LINUX_SHARE_SESSION_KEYS.has(key);
      if (
        !isProcess(node.expression) ||
        !key ||
        (!HOST_PROCESS_KEYS.has(key) && !desktopClientToken && !linuxShareSession) ||
        writing
      )
        violation = true;
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.initializer &&
      isProcess(node.initializer) &&
      ts.isObjectBindingPattern(node.name) &&
      node.name.elements.some(
        (entry) => (entry.propertyName ?? entry.name).getText(source) === 'env'
      )
    )
      violation = true;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violation;
}
