import type { z } from 'zod';

export interface FeishuMobileRead {
  id: string;
  group: string;
  title: string;
  description: string;
  scopes: readonly string[];
  schema: z.ZodObject;
  read(
    input: Record<string, unknown>,
    request: (path: string, body?: Record<string, unknown>) => Promise<Record<string, unknown>>,
    subject: string
  ): Promise<Record<string, unknown>>;
}
