export type AutomationSignalReader = (
  sql: string,
  params: string[]
) => Promise<Record<string, unknown>[]>;

export type OwnerAutomationSignal = (
  owner: { tenantId: string; userId: string; ownerId: string },
  now: Date,
  view: 'changes' | 'current'
) => Promise<readonly Record<string, unknown>[]>;
