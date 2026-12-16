export type CodingApprovalScope = {
  mutablePaths: readonly string[];
  testCommand: readonly string[];
  allowNodeVersion?: boolean;
};

export function codingDocumentApprovalAllowed(
  capability: string,
  input: unknown,
  documentId: string | undefined
): boolean {
  if (capability !== 'office.use' || !documentId || !input || typeof input !== 'object')
    return false;
  const row = input as Record<string, unknown>;
  if (
    row.operation !== 'transact' ||
    Object.keys(row).some((key) => !['operation', 'arguments'].includes(key)) ||
    !row.arguments ||
    typeof row.arguments !== 'object' ||
    Array.isArray(row.arguments)
  )
    return false;
  const args = row.arguments as Record<string, unknown>;
  return (
    args.documentId === documentId &&
    Object.keys(args).every((key) =>
      ['documentId', 'baseVersion', 'baseDigest', 'commands'].includes(key)
    ) &&
    Array.isArray(args.commands) &&
    args.commands.length > 0 &&
    args.commands.every((command: unknown) => {
      if (!command || typeof command !== 'object' || Array.isArray(command)) return false;
      const patch = command as Record<string, unknown>;
      return (
        patch.type === 'patchSourceRange' &&
        Object.keys(patch).every((key) =>
          ['type', 'startCharacter', 'endCharacter', 'expectedText', 'replacement'].includes(key)
        )
      );
    })
  );
}

/** Only the isolated verifier's explicit operations may be confirmed automatically. */
export function codingApprovalAllowed(
  capability: string,
  input: unknown,
  scope: CodingApprovalScope
): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const args = input as Record<string, unknown>;
  const keysWithin = (keys: string[]) => Object.keys(args).every((key) => keys.includes(key));
  if (capability === 'project.process.run') {
    const command = JSON.stringify(args.command);
    return (
      keysWithin(['command', 'cwd', 'timeoutMs', 'verifyBehavior']) &&
      (args.verifyBehavior === undefined ||
        (typeof args.verifyBehavior === 'string' &&
          command === JSON.stringify(scope.testCommand))) &&
      (args.cwd === undefined || args.cwd === '') &&
      (command === JSON.stringify(scope.testCommand) ||
        command === '["git","diff"]' ||
        (scope.allowNodeVersion === true && command === '["node","--version"]'))
    );
  }
  if (capability === 'workspace.files.edit' || capability === 'workspace.files.write') {
    return (
      typeof args.path === 'string' &&
      scope.mutablePaths.includes(args.path) &&
      keysWithin(
        capability === 'workspace.files.edit'
          ? ['path', 'expectedVersion', 'oldString', 'newString', 'replaceAll']
          : ['path', 'expectedVersion', 'content']
      )
    );
  }
  return false;
}
