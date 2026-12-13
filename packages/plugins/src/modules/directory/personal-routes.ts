import { RouteError, type HostRoute } from '@keeco/contracts/host-route';
import { isEntityId } from '@keeco/ids';
import { z } from 'zod';
import {
  ContactError,
  personalContactCreateSchema,
  personalContactListSchema,
  personalContactRemoveSchema,
  personalContactUpdateSchema,
  type PersonalContact
} from './personal-repository.js';

/** The owner's contacts, already bound to the caller and the host's policy. */
export interface PersonalContactRouteContext {
  list(
    input: z.infer<typeof personalContactListSchema>
  ): Promise<{ contacts: PersonalContact[]; nextCursor?: string }>;
  create(input: z.infer<typeof personalContactCreateSchema>): Promise<PersonalContact>;
  update(id: string, input: z.infer<typeof personalContactUpdateSchema>): Promise<PersonalContact>;
  remove(
    id: string,
    input: z.infer<typeof personalContactRemoveSchema>
  ): Promise<{ id: string; deleted: true; revision: number }>;
}

const contactParams = z.strictObject({ id: z.string().refine(isEntityId) });
type ContactParams = z.infer<typeof contactParams>;

export const listPersonalContactsRoute = {
  method: 'GET',
  path: '/api/v1/personal-contacts',
  operation: 'contact.list' as const,
  capability: 'directory.read',
  query: personalContactListSchema,
  handler: (ctx, { query }) => ctx.list(query)
} satisfies HostRoute<
  PersonalContactRouteContext,
  unknown,
  z.infer<typeof personalContactListSchema>
>;

export const createPersonalContactRoute = {
  method: 'POST',
  path: '/api/v1/personal-contacts',
  operation: 'contact.create' as const,
  capability: 'directory.create',
  body: personalContactCreateSchema,
  handler: async (ctx, { body }) => ({ contact: await ctx.create(body) })
} satisfies HostRoute<
  PersonalContactRouteContext,
  unknown,
  unknown,
  z.infer<typeof personalContactCreateSchema>
>;

export const updatePersonalContactRoute = {
  method: 'POST',
  path: '/api/v1/personal-contacts/:id',
  operation: 'contact.update' as const,
  capability: 'directory.update',
  params: contactParams,
  body: personalContactUpdateSchema,
  handler: async (ctx, { params, body }) => ({ contact: await ctx.update(params.id, body) })
} satisfies HostRoute<
  PersonalContactRouteContext,
  ContactParams,
  unknown,
  z.infer<typeof personalContactUpdateSchema>
>;

export const removePersonalContactRoute = {
  method: 'POST',
  path: '/api/v1/personal-contacts/:id/remove',
  operation: 'contact.delete' as const,
  capability: 'directory.delete',
  params: contactParams,
  body: personalContactRemoveSchema,
  handler: (ctx, { params, body }) => ctx.remove(params.id, body)
} satisfies HostRoute<
  PersonalContactRouteContext,
  ContactParams,
  unknown,
  z.infer<typeof personalContactRemoveSchema>
>;

export const personalContactRoutes = [
  listPersonalContactsRoute,
  createPersonalContactRoute,
  updatePersonalContactRoute,
  removePersonalContactRoute
];

export const personalContactInvalid = () =>
  new RouteError(400, 'contact_invalid', '请输入有效的联系人信息。');

/** The refusal every host answers for a failure the contact owner names, else null. */
export function personalContactRefusal(error: unknown): RouteError | null {
  if (error instanceof z.ZodError) return personalContactInvalid();
  if (error instanceof ContactError)
    return new RouteError(error.statusCode, 'contact_conflict', error.message);
  if (error instanceof Error && 'statusCode' in error && 'applicationPublicMessage' in error)
    return new RouteError(
      Number(error.statusCode),
      'directory_access_denied',
      String(error.applicationPublicMessage)
    );
  return null;
}
