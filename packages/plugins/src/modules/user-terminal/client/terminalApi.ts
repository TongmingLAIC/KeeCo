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
  close: async (id: string) => {
    try {
      await terminalCommand(id, { action: 'close' });
    } catch (error) {
      if (!(error instanceof Error) || !('status' in error) || error.status !== 404) throw error;
    }
  }
};
