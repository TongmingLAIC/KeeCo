import type { UserTerminalFrame, UserTerminalInfo, TerminalOperation } from '@keeco/contracts';
import { apiCommand } from '@keeco/shared/api/client';
export const terminalCommand = <T = { info: UserTerminalInfo }>(
  id: string,
  operation: TerminalOperation,
  signal?: AbortSignal
) =>
  apiCommand<T>(
    `/api/v1/user-terminals/${encodeURIComponent(id)}`,
    operation,
    signal ? { signal } : undefined
  );
export const readTerminal = (id: string, after?: number, lease?: string, signal?: AbortSignal) =>
  terminalCommand<UserTerminalFrame>(
    id,
    {
      action: 'read',
      ...(after === undefined ? {} : { after }),
      ...(lease ? { lease } : {})
    },
    signal
  );
export const terminalResourcePolicy = {
  id: 'terminal',
  rename: async (id: string, title: string) => {
    await terminalCommand(id, { action: 'rename', title });
  },
  validateId: (id: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id),
  close: (id: string) => closeTerminal(id)
};

/** One close flight per terminal: duplicate clicks and parallel hosts share it
    instead of double-firing the kill. A transient kill confirm failure
    (ConPTY teardown latency) retries before surfacing. */
const closingTerminals = new Map<string, Promise<void>>();
export function closeTerminal(id: string): Promise<void> {
  const flight = closingTerminals.get(id);
  if (flight) return flight;
  const close = (async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        await terminalCommand(id, { action: 'close' });
        return;
      } catch (error) {
        // A missing terminal is already gone — the close succeeded earlier.
        const status = error && typeof error === 'object' ? (error as { status?: number }).status : undefined;
        if (status === 404) return;
        if (attempt >= 2) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
    }
  })().finally(() => closingTerminals.delete(id));
  closingTerminals.set(id, close);
  return close;
}
