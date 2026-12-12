import { z } from 'zod';

const name = z.string().trim().min(1).max(160);
const memberId = z.string().min(1).max(512);
const version = z.number().int().positive();

export const starmapAgentMemberSchema = z.strictObject({
  id: memberId,
  name: z.string().min(1)
});
export type StarmapAgentMember = z.infer<typeof starmapAgentMemberSchema>;

export const starmapAgentGroupSchema = z.strictObject({
  id: z.uuidv7(),
  name,
  version,
  members: z.array(starmapAgentMemberSchema)
});
export type StarmapAgentGroup = z.infer<typeof starmapAgentGroupSchema>;

export interface StarmapAgentDirectory {
  groups: StarmapAgentGroup[];
  candidates: StarmapAgentMember[];
  enterpriseGroups?: (StarmapAgentGroup & { source: { id: string; name: string } })[];
  canManage: boolean;
}

export const starmapAgentGroupCreateSchema = z.strictObject({
  name,
  memberIds: z.array(memberId)
});
export const starmapAgentGroupUpdateSchema = starmapAgentGroupCreateSchema.extend({
  version,
  previousMemberIds: z.array(memberId).optional()
});
export const starmapAgentGroupRemoveSchema = z.strictObject({ version });

export const starmapGroupCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('create'), input: starmapAgentGroupCreateSchema }),
  z.strictObject({
    action: z.literal('update'),
    id: z.uuidv7(),
    input: starmapAgentGroupUpdateSchema
  }),
  z.strictObject({
    action: z.literal('remove'),
    id: z.uuidv7(),
    input: starmapAgentGroupRemoveSchema
  })
]);
