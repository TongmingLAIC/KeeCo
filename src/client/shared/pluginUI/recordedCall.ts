import type { ComponentType, ReactNode } from 'react';

export interface CallSummary {
  status: string;
  tone: 'warning' | 'success' | 'neutral';
  note?: string | undefined;
  content: ReactNode;
}

export interface RecordedCall {
  expanded?: ComponentType<{ result: unknown }>;
  summary?(call: {
    tool: string;
    input: unknown;
    status: string;
    output: Record<string, unknown> | undefined;
    approval: 'approved' | 'rejected' | 'cancelled' | null;
    truncated: boolean;
    result: unknown;
  }): CallSummary | undefined;
}

export type RecordedCallProvider = (tool: string) => RecordedCall | undefined;
