import type { TableQueryParams } from '@keeco/shared/api/types';
import type { RequestOptions } from './client';

type Query = NonNullable<RequestOptions['query']>;
type QueryFields<T> = { [Key in keyof T]: Query[string] };

export function asQuery<T extends QueryFields<T>>(params?: T): Query | undefined {
  return params;
}

export function asTableQuery<T extends TableQueryParams & QueryFields<T>>(
  params?: T
): Query | undefined {
  if (!params) return undefined;
  const { page, pageSize, ...filters } = params;
  return {
    ...filters,
    limit: pageSize,
    offset: pageSize && page ? (page - 1) * pageSize : undefined
  };
}
