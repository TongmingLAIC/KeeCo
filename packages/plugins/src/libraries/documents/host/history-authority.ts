import type { InvocationContext } from '@keeco/agent-runtime';
import type { ReviewScope } from '@keeco/office';

export type OfficeHistoryAuthority = (invocation: {
  runId: string;
  principal: Pick<
    InvocationContext['principal'],
    'tenantId' | 'workspaceId' | 'subjectId' | 'subjectKind'
  >;
}) => Promise<ReviewScope[] | null>;
