const renamed: Readonly<Record<string, string>> = {
  'project.shell.run': 'shell.run',
  'project.shell.wait': 'shell.wait',
  'project.shell.stop': 'shell.stop'
};

/** Receipts, approvals and ledger rows keep the id they were recorded under, because their
 * digests and declarations are bound to it. Compare a recorded id through this function. */
export const currentCapabilityId = (recorded: string): string =>
  Object.hasOwn(renamed, recorded) ? renamed[recorded]! : recorded;
