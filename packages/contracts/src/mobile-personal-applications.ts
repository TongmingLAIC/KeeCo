import { mobileAccountTodoSchema } from './todo-sharing.js';
import { z } from 'zod';
import {
  personalContactListSchema,
  personalContactCreateSchema,
  personalContactUpdateSchema,
  personalContactRemoveSchema
} from './personal-contacts.js';
import { personalAgendaInput, agendaEventMutationSchema } from './personal-agenda.js';
const id = z.uuid({ version: 'v7' }).refine((v) => v === v.toLowerCase());
export const mobilePersonalPayloads = {
  'account.todos': mobileAccountTodoSchema,
  'contact.list': personalContactListSchema,
  'contact.create': personalContactCreateSchema,
  'contact.update': personalContactUpdateSchema.extend({ id }),
  'contact.delete': personalContactRemoveSchema.extend({ id }),
  'agenda.due': z.strictObject({}),
  'agenda.dismiss': z.strictObject({ eventId: id, until: z.iso.datetime({ offset: true }) }),
  'agenda.snapshot': z.strictObject({
    from: z.iso.date().optional(),
    until: z.iso.date().optional()
  }),
  'agenda.capabilities': z.strictObject({}),
  'agenda.create': z.strictObject({
    commandKey: z.string().min(1).max(200),
    event: personalAgendaInput
  }),
  'agenda.mutate': z.strictObject({
    sourceId: id,
    eventId: id,
    mutation: agendaEventMutationSchema
  }),
  'notification.list': z.strictObject({ limit: z.number().int().min(0).max(50).default(20) }),
  'notification.read': z.strictObject({ id })
};
export type MobilePersonalOperation = keyof typeof mobilePersonalPayloads;
