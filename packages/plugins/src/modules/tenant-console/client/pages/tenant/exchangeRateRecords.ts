import { useQuery } from '@tanstack/react-query';
import { apiQuery, type ExchangeRate, type PaginationMeta } from '@keeco/shared/api';

export interface ExchangeRateRecord extends ExchangeRate {
  rateDecimal: string;
}

export function useExchangeRateRecords(tenantId: string, page: number) {
  return useQuery({
    queryKey: ['exchange-rate-records', tenantId, page],
    queryFn: () =>
      apiQuery<{ data: ExchangeRateRecord[]; pagination: PaginationMeta }>(
        '/api/v1/billing/exchange-rates',
        { query: { page, limit: 6 } }
      ),
    enabled: Boolean(tenantId),
    retry: false
  });
}

export function displayRate(decimal: string) {
  const [integer, fraction = ''] = decimal.split('.');
  return integer + '.' + fraction.replace(/0+$/, '').padEnd(6, '0');
}
