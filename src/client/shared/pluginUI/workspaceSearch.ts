import type { ReactNode } from 'react';
export type CapabilitySearchProvider = (input: {
  enabled: boolean;
  unavailable: readonly string[];
  term: string;
}) => {
  source?: { isError: boolean; isFetching: boolean; isPending: boolean; refetch(): unknown };
  items: readonly {
    kind: string;
    id: string;
    title: string;
    location: string;
    excerpt: string;
    href: string;
    otherMatch?: boolean;
    icon?: ReactNode;
  }[];
};
