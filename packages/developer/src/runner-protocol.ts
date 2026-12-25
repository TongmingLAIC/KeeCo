import { z } from 'zod';
export interface RunnerFailure {
  message: string;
  stack: string;
  code?: string | undefined;
  cause?: RunnerFailure | undefined;
}
export type ToRunner =
  | {
      type: 'start';
      /** A module whose `load` resolves names from inside the package. */
      entry: string;
      modules: { name: string; config: unknown }[];
      capabilities: readonly string[];
    }
  | { type: 'call'; id: string; operation: string; input: unknown; call: Record<string, unknown> }
  | { type: 'cancel'; id: string }
  | ({ type: 'response'; id: string } & (
      | { url: string; status: number; headers: [string, string][]; body: string }
      | { error: string; code: string }
    ));
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const failure: z.ZodType<RunnerFailure> = z.lazy(() =>
  z.object({
    message: z.string().max(65536),
    stack: z.string().max(131072),
    code: z.string().optional(),
    cause: failure.optional()
  })
);
const id = z.string().max(64);
export const runnerMessage = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready'), operations: z.array(z.string()) }),
  z.object({ type: z.literal('crash'), error: failure }),
  z.object({
    type: z.literal('log'),
    call: id.optional(),
    level: z.enum(['debug', 'info', 'warn', 'error']),
    text: z.string().max(16384)
  }),
  z.object({
    type: z.literal('fetch'),
    id,
    call: id,
    method: z.string().max(32),
    url: z.string().max(8192),
    headers: z.array(z.tuple([z.string().max(256), z.string().max(8192)])).max(128),
    body: z
      .string()
      .max(3 * 1024 * 1024)
      .optional()
  }),
  z.object({ type: z.literal('result'), id, value: z.unknown() }),
  z.object({ type: z.literal('error'), id, error: failure })
]);
export type FromRunner = z.infer<typeof runnerMessage>;
