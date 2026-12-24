import type { ReactNode } from 'react';
import type { MemoryScope, MemoryScopeView } from '@keeco/contracts';
import type { UseQueryResult } from '@tanstack/react-query';
import { optionalContribution } from './discovery';
export interface MemoryDocumentBlocks<Draft extends { remove?: boolean }> {
  render(
    text: string,
    keyword: string,
    active: boolean,
    edit: (draft: Draft) => void
  ): {
    body: string;
    matched: boolean;
    content: ReactNode;
  };
  patch(text: string, draft: Draft): string | undefined;
  rebase(draft: Draft, text: string, latest: string): Draft | undefined;
  title(draft: Draft): string;
  fields(
    value: Draft,
    disabled: boolean,
    invalid: boolean,
    change: (draft: Draft) => void
  ): ReactNode;
  conflict(rebased: boolean): string;
}

export type MemoryDocumentPage = <Draft extends { remove?: boolean }>(props: {
  blocks: MemoryDocumentBlocks<Draft>;
  href(kind?: MemoryScope, id?: string): string;
  inPlugin: boolean;
  scopes: UseQueryResult<MemoryScopeView[]>;
}) => ReactNode;
export const MemoryPage = optionalContribution<MemoryDocumentPage>(
  'memory.document',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/memory.document.ts',
    { eager: true, import: 'default' }
  )
);
