import type { ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';

export interface MaterialEntry {
  id: string;
  name: string;
  source: string;
  date?: string;
  icon: ReactNode;
  preview: (onBack: () => void) => ReactNode;
}

export interface MaterialSource {
  label: string;
  order: number;
  query: Pick<
    UseQueryResult,
    'isEnabled' | 'isPending' | 'isError' | 'isFetching' | 'error' | 'refetch'
  >;
  entries: MaterialEntry[];
  emptyText?: string;
}

export type MaterialSourcesHook = (input: {
  view: 'recent' | 'mine' | 'shared' | 'favorites';
  owner: readonly (string | undefined)[];
}) => MaterialSource[];
