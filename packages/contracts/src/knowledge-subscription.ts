import { z } from 'zod';
import type { SessionPluginSelection } from './session-plugins.js';

const id = z.uuidv7().regex(/^[0-9a-f-]+$/);
/** How many days back a brief looks. The worker's own default when a plan says nothing. */
export const subscriptionPlanDays = z.number().int().min(1).max(90);
export const subscriptionPlanDefaultDays = 5;
export const subscriptionPlanOrientations = ['follow', 'landscape', 'portrait'] as const;
export const subscriptionPlanFields = z.strictObject({
  name: z.string().trim().min(1).max(80),
  sources: z
    .array(z.string().trim().min(1).max(100))
    .min(1)
    .max(12)
    .refine((names) => new Set(names).size === names.length),
  focus: z.string().trim().max(1200),
  days: subscriptionPlanDays.default(subscriptionPlanDefaultDays),
  orientation: z.enum(subscriptionPlanOrientations).default('follow')
});
export const subscriptionPlanSchema = subscriptionPlanFields.extend({
  id,
  version: z.number().int().positive()
});
export const subscriptionPlanChoice = z.strictObject({ planId: id.optional() });
export const knowledgeSessionConfig = z.strictObject({ plan: subscriptionPlanSchema.optional() });
export const knowledgeSourceImageHosts = z.array(z.string().max(253)).max(30);
/** Extra image CDN hosts one operator may admit from the plugin page. */
export const hostNetworkHostLimit = 64;
/** A public DNS host name: the only thing a person may admit as an image CDN. */
export function isPublicHost(value: string) {
  return /^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]{2,}$/i.test(value) && value.length <= 253;
}
export const knowledgeSourcePreview = z.object({
  listing: z.url(),
  articles: z
    .array(z.object({ title: z.string().min(1).max(180), url: z.url() }))
    .min(1)
    .max(3),
  imageHosts: knowledgeSourceImageHosts.optional()
});
export type KnowledgeSourcePreview = z.infer<typeof knowledgeSourcePreview>;
export type SubscriptionPlan = z.infer<typeof subscriptionPlanSchema>;
const date = z.iso.datetime({ offset: true });
const text = z.string().trim().min(1);
const source = z.object({
  source: text.max(256),
  title: text.max(512),
  description: text.max(4000),
  url: z
    .url({ protocol: /^https$/, abort: true })
    .max(2048)
    .refine((value) => {
      const link = new URL(value);
      return isPublicHost(link.hostname) && !link.username && !link.password;
    })
});
export const linkeeIssueSchema = z
  .object({
    id: z.uuid().optional(),
    periodEnd: z.iso.date().optional(),
    number: z.number().int().positive().optional(),
    publishedAt: date.optional(),
    title: text.max(512),
    topic: text.max(80),
    summary: text.max(4000),
    articles: z.array(source).min(1).max(100),
    production: z
      .array(
        z.object({
          agent: text.max(100),
          completedAt: date,
          description: text.max(4000)
        })
      )
      .max(32)
      .optional()
  })
  .refine((issue) => Boolean(issue.publishedAt || (issue.periodEnd && issue.id)));

export type LinkeeIssue = z.infer<typeof linkeeIssueSchema>;
export interface LinkeeBriefing {
  linkeeBrief: LinkeeIssue | null;
  receiving: boolean;
  sessionId?: string;
  unavailable?: boolean;
  paused?: boolean;
}
export type SubscriptionPlanDirectory = {
  sources: string[];
  plans: SubscriptionPlan[];
  videoAvailable: boolean;
  builtinSources?: { name: string; hostname: string }[];
  customSources?: { id: string; name: string; listing: string }[];
};

export function knowledgePlanSelection(
  planId: string
): Extract<SessionPluginSelection, { cordis: unknown }> {
  return {
    cordis: { sourceNamespace: 'bundled', packageKey: 'knowledge-subscription' },
    config: { planId },
    operations: [
      'knowledge.brief',
      'knowledge.video',
      // A brief can refuse an image CDN. Agreeing to admit it has to read and
      // save networkHosts in this same session. Narration is configured from the
      // plugin page's own session, not while reading a brief.
      'knowledge.config.get',
      'knowledge.config.save'
    ]
  };
}

export function isKnowledgeSubscription(
  selection: SessionPluginSelection
): selection is Extract<SessionPluginSelection, { cordis: unknown }> {
  return (
    'cordis' in selection &&
    selection.cordis.sourceNamespace === 'bundled' &&
    selection.cordis.packageKey === 'knowledge-subscription'
  );
}
const briefHistoryEntrySchema = z.object({
  id: z.string(),
  sessionId: id,
  itemId: z.string(),
  artifactId: id,
  publishedAt: z.iso.datetime(),
  title: z.string(),
  headlines: z.array(z.string()),
  /** The plan the host sealed the brief to. Absent on a brief made without one. */
  planId: z.string().optional()
});

export const briefHistoryPageSchema = z.object({
  issues: z.array(briefHistoryEntrySchema),
  next: z.string().nullable()
});

export type BriefHistoryEntry = z.infer<typeof briefHistoryEntrySchema>;
export type BriefHistoryPage = z.infer<typeof briefHistoryPageSchema>;
