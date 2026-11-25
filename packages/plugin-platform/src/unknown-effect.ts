/** The failure recorded when finished execution leaves an external effect nobody can confirm. */
export function unknownSideEffectFailure(input: {
  runId: string;
  callId: string;
  providerOrTool: string;
  /** The stored receipt: JSON text on SQLite, a decoded object on PostgreSQL. */
  receipt: unknown;
}): { code: 'unknown_side_effect'; message: string } {
  const parsed = typeof input.receipt === 'string' ? parse(input.receipt) : input.receipt;
  const reason = (parsed as { reason?: unknown } | null)?.reason;
  const detail = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
  return {
    code: 'unknown_side_effect',
    message: `run ${input.runId} ended with an unconfirmed external effect: ${input.providerOrTool} call ${input.callId}${
      detail ? ` (${detail})` : ''
    }`
  };
}

function parse(receipt: string): unknown {
  try {
    return JSON.parse(receipt);
  } catch {
    return null;
  }
}
