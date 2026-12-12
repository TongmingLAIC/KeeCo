/** Classification consumes host registrations only. Tool arguments cannot lower risk. */
export type OperationRisk = 'session-owned' | 'read' | 'create' | 'modify' | 'external' | 'unknown';

export function operationRisk(input: {
  id: string;
  operation?: string;
  sideEffect: 'none' | 'idempotent' | 'external-unknown';
}): OperationRisk {
  if (input.sideEffect === 'none') return 'read';
  if (input.sideEffect === 'external-unknown')
    return /^(web\.|browser\.|project\.process\.|shell\.|external\.)/.test(input.id)
      ? 'external'
      : 'unknown';
  const operation = input.operation ?? input.id.split('.').at(-1);
  return ['create', 'new', 'add', 'insert'].includes(operation ?? '') || input.id === 'report.html'
    ? 'create'
    : 'modify';
}
