export const retiredApplicationPrefix = 'app.';

const renamed: Readonly<Record<string, string>> = {
  'project.files.list': 'workspace.files.list',
  'project.files.read': 'workspace.files.read',
  'project.files.glob': 'workspace.files.glob',
  'project.files.search': 'workspace.files.search',
  'project.files.write': 'workspace.files.write',
  'project.files.edit': 'workspace.files.edit',
  'project.files.remove': 'workspace.files.remove',
  'project.files.observe': 'workspace.files.observe',
  'project.files.mkdir': 'workspace.files.mkdir',
  'project.files.move': 'workspace.files.move',
  'project.files.copy': 'workspace.files.copy',
  'project.files.remove_node': 'workspace.files.remove_node',
  'project.git.status': 'git.status',
  'project.git.diff': 'git.diff',
  'project.git.log': 'git.log',
  'project.git.commit': 'git.commit',
  'project.git.review': 'git.review',
  'project.git.index_update': 'git.index_update',
  'project.git.commit_staged': 'git.commit_staged',
  'project.git.branch_change': 'git.branch_change',
  'project.git.conflict_resolve': 'git.conflict_resolve',
  'project.git.operation': 'git.operation',
  'project.shell.run': 'shell.run',
  'project.shell.wait': 'shell.wait',
  'project.shell.stop': 'shell.stop'
};

/** Receipts, approvals and ledger rows keep the id they were recorded under, because their
 * digests and declarations are bound to it. Compare a recorded id through this function. */
export const currentCapabilityId = (recorded: string): string =>
  Object.hasOwn(renamed, recorded) ? renamed[recorded]! : recorded;
