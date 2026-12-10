import { z } from 'zod';

const entityId = z.uuid({ version: 'v7' }).refine((value) => value === value.toLowerCase());
const instant = z.iso.datetime({ offset: true });

export const ownerItemKindSchema = z.enum([
  'commitment',
  'waiting',
  'decision',
  'follow_up',
  'reminder'
]);
export const ownerItemStateSchema = z.enum([
  'candidate',
  'open',
  'waiting',
  'done',
  'dropped',
  'dismissed',
  'expired'
]);
export const ownerItemNextActorSchema = z.enum(['owner', 'keebot', 'other']);
export const ownerItemEvidenceSchema = z.strictObject({
  kind: z.enum(['session_item', 'signal', 'todo', 'agenda_event']),
  id: z.string().min(1).max(200)
});

const fields = {
  kind: ownerItemKindSchema,
  title: z.string().trim().min(1).max(200),
  outcome: z.string().trim().max(1000).optional(),
  nextActor: ownerItemNextActorSchema,
  counterpartContactId: entityId.optional(),
  reviewAt: instant.optional(),
  dueAt: instant.optional()
};

/** What a run may put forward; the host decides trust, state and ownership. */
export const ownerItemProposalSchema = z.strictObject({
  ...fields,
  evidence: z.array(ownerItemEvidenceSchema).min(1).max(8)
});
export const ownerItemCreateSchema = z.strictObject({
  ...fields,
  commandKey: z.string().min(1).max(200)
});
export const ownerItemUpdateSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  title: fields.title.optional(),
  outcome: z.string().trim().max(1000).nullable().optional(),
  nextActor: ownerItemNextActorSchema.optional(),
  counterpartContactId: entityId.nullable().optional(),
  reviewAt: instant.nullable().optional(),
  dueAt: instant.nullable().optional(),
  state: z.enum(['open', 'done', 'dropped', 'dismissed']).optional()
});

/** The owner's answer to a reminder: look again at a chosen time, or not for now. */
export const ownerItemResponseSchema = z.discriminatedUnion('response', [
  z.strictObject({
    expectedRevision: z.number().int().positive(),
    response: z.literal('later'),
    until: instant
  }),
  z.strictObject({ expectedRevision: z.number().int().positive(), response: z.literal('ignore') })
]);

/** Why an item is put in front of the owner now, in one sentence. */
export const ownerItemRemindSchema = z.strictObject({
  expectedRevision: z.number().int().positive(),
  reason: z.string().trim().min(1).max(300)
});

export type OwnerItemResponse = z.infer<typeof ownerItemResponseSchema>;
export type OwnerItemKind = z.infer<typeof ownerItemKindSchema>;
export type OwnerItemState = z.infer<typeof ownerItemStateSchema>;
export type OwnerItemNextActor = z.infer<typeof ownerItemNextActorSchema>;
export type OwnerItemEvidence = z.infer<typeof ownerItemEvidenceSchema>;
export type OwnerItemProposal = z.infer<typeof ownerItemProposalSchema>;
export type OwnerItemCreate = z.infer<typeof ownerItemCreateSchema>;
export type OwnerItemUpdate = z.infer<typeof ownerItemUpdateSchema>;

export interface OwnerItem {
  id: string;
  kind: OwnerItemKind;
  title: string;
  outcome: string | null;
  state: OwnerItemState;
  nextActor: OwnerItemNextActor;
  counterpartContactId: string | null;
  reviewAt: string | null;
  dueAt: string | null;
  trust: 'owner' | 'member' | 'external';
  createdBy: 'owner' | 'conversation' | 'triage' | 'consolidation';
  /** Reminders the owner ignored in a row since last acting on the item. */
  ignored: number;
  /** Set while a reminder is waiting for the owner's answer. */
  remindedAt: string | null;
  remindReason: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export interface OwnerItemEvent {
  seq: number;
  at: string;
  actor: 'owner' | 'keebot' | 'host';
  kind:
    | 'proposed'
    | 'created'
    | 'confirmed'
    | 'updated'
    | 'reminded'
    | 'responded'
    | 'closed'
    | 'reopened'
    | 'expired';
  runId: string | null;
  detail: Record<string, unknown>;
}

export interface OwnerItemLink {
  targetKind: OwnerItemEvidence['kind'];
  targetId: string;
  role: 'evidence';
}

export interface OwnerItemDetail extends OwnerItem {
  events: OwnerItemEvent[];
  links: OwnerItemLink[];
}

export interface OwnerItemPage {
  items: OwnerItem[];
  nextCursor?: string;
}

/** States that still ask for attention; everything else is closed. */
export const ownerItemLiveStates = ['candidate', 'open', 'waiting'] as const;

/** After this many reminders ignored in a row an item stops asking and only stays listed. */
export const ownerItemQuietAfter = 3;

/**
 * Whether an item asks for the owner's attention now. A review time, once
 * set, decides alone; without one a deadline within a day does.
 */
export function ownerItemDue(
  item: Pick<OwnerItem, 'state' | 'reviewAt' | 'dueAt' | 'ignored'>,
  now: number
): boolean {
  if (item.state !== 'open' && item.state !== 'waiting') return false;
  if (item.ignored >= ownerItemQuietAfter) return false;
  if (item.reviewAt) return Date.parse(item.reviewAt) <= now;
  return !!item.dueAt && Date.parse(item.dueAt) <= now + 86_400_000;
}
