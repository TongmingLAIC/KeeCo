import type { ComponentType, ReactNode } from 'react';

export interface DashboardScope {
  identity: string;
  enabled: boolean;
}

export interface DashboardSection {
  useOverview: (scope: DashboardScope & { today: string }) => ReactNode;
  Summary?: ComponentType<DashboardScope>;
  refreshOnAttention?: readonly string[];
}

export const dateKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
