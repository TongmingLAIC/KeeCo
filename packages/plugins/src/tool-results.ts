import { utf8ByteLength } from '@keeco/contracts/utf8';

type Fields = Record<string, unknown>;

export interface ResultPreview {
  value: unknown;
  read: Record<string, string>;
  totalCharacters: number;
  bytes: number;
  /** Largest view, in bytes. */
  limit: number;
  failed: boolean;
  run?: { guided: boolean; legacy: boolean | 'text-only' } | undefined;
}

/** Trusted presenters may select a view of an authorized result. They never own readback. */
export interface ToolResultPolicy {
  /** Related definitions to consider when this entry is selected or succeeds. */
  readonly nextTools?: readonly string[];
  completedCommand?(
    value: unknown
  ): { id: string; status: 'completed'; exitCode: number } | undefined;
  page?(value: Fields, callId: string): Fields;
  guided?(args: unknown): boolean;
  isPage?(args: unknown): boolean;
  empty?(value: unknown): boolean;
  failed?(value: unknown): boolean;
  prune?(
    value: unknown,
    args: unknown,
    minBytes: number,
    read: Record<string, string>
  ): string | null;
  canPreview?(value: unknown, invocation?: { args: unknown }): boolean;
  /** undefined delegates to the generic view; null preserves the original. */
  preview?(input: ResultPreview): string | null | undefined;
  details?(payload: unknown): { fields: Fields; omitExcerpt?: boolean } | undefined;
  compact?(args: unknown, value: unknown, callId: string, continuity: boolean): string | undefined;
}

export type ToolResultProvider = (tool: string) => ToolResultPolicy | undefined;

export const isResultRecord = (value: unknown): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const resultBytes = (value: unknown) => utf8ByteLength(JSON.stringify(value));

export function fitResultItems<T>(items: T[], bytes: number) {
  return items.filter((item) => {
    const cost = resultBytes(item) + 1;
    if (cost > bytes) return false;
    bytes -= cost;
    return true;
  });
}
