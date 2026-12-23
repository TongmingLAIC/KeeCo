import { z } from 'zod';
import { linkeeIssueSchema } from '@keeco/contracts';

const topics = { 'ai-os': 'AI OS', 'risc-v-ai': 'RISC-V + AI' };
export const publicEditions = z.object({
  items: z.array(z.object({ id: z.uuid() })).max(20)
});

const publicEdition = z.object({
  id: z.uuid(),
  title: z.string(),
  summary: z.string(),
  topic: z.enum(['ai-os', 'risc-v-ai']),
  periodEnd: z.iso.date(),
  publishedAt: linkeeIssueSchema.shape.publishedAt,
  number: linkeeIssueSchema.shape.number,
  production: linkeeIssueSchema.shape.production,
  articleCount: z.number().int().positive(),
  articles: z
    .array(
      z.object({
        content: z.object({
          title: z.string(),
          summary: z.string(),
          sourceName: z.string(),
          sourceUrl: z.string()
        })
      })
    )
    .max(100)
});

// A calendar period alone never establishes a release time or an editorial history.
export function readPublicEdition(detail: unknown, id: string) {
  const value = publicEdition.parse(detail);
  if (value.id !== id || value.articleCount !== value.articles.length)
    throw new Error('briefing_edition_changed');
  return linkeeIssueSchema.parse({
    id,
    periodEnd: value.periodEnd,
    ...(value.publishedAt && { publishedAt: value.publishedAt }),
    ...(value.number && { number: value.number }),
    ...(value.production && { production: value.production }),
    title: value.title,
    summary: value.summary,
    topic: topics[value.topic],
    articles: value.articles.map(({ content }) => ({
      source: content.sourceName,
      title: content.title,
      description: content.summary,
      url: content.sourceUrl
    }))
  });
}
