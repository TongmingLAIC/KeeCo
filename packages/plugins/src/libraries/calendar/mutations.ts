import { z } from 'zod';

import { agendaEventMutationSchema } from '@keeco/contracts';
export { agendaEventMutationSchema, agendaEventChangesSchema } from '@keeco/contracts';
export type AgendaEventMutation = z.infer<typeof agendaEventMutationSchema>;
export interface AgendaEventWriteReceipt {
  runId: string;
  /** Original execution correlation, including native tool:<key> references. */
  callId: string;
  outcome: 'updated' | 'deleted';
}

export function agendaWriteUnconfirmed() {
  const message = '日程操作结果尚未确认，请先同步并核对原日程。';
  return Object.assign(new Error(message), {
    code: 'agenda_write_unconfirmed',
    statusCode: 503,
    agendaPublicMessage: message
  });
}
