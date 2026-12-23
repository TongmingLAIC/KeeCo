import { SessionError, type SessionRecord } from './domain.js';

/** Also guard untyped callers; TypeScript alone cannot retire persisted writers. */
export function assertCurrentAliasKind(kind: string): void {
  if (kind === 'assistant')
    throw new SessionError('retired_alias_source', '旧产品来源只能读取，不能创建新会话身份。');
}

/** Decode old persisted snapshots without rewriting their signed bytes/digest. */
export function readHistoricalContext(
  value: unknown
): NonNullable<SessionRecord['forkOrigin']>['context'] {
  if (!Array.isArray(value)) throw new Error('invalid_historical_context');
  return value.map((section: unknown) => {
    if (!section || typeof section !== 'object') throw new Error('invalid_historical_context');
    const entry = section as Record<string, unknown>;
    // This spelling is accepted only when reading immutable pre-cutover data.
    const role = entry.role === 'assistant' ? 'agent' : entry.role;
    if (
      !['input', 'agent', 'summary', 'notice'].includes(String(role)) ||
      typeof entry.text !== 'string' ||
      (entry.inputId !== null && typeof entry.inputId !== 'string')
    )
      throw new Error('invalid_historical_context');
    return {
      role: role as 'input' | 'agent' | 'summary' | 'notice',
      text: entry.text,
      inputId: entry.inputId as string | null
    };
  });
}
