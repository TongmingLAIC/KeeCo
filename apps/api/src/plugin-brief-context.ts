import { z } from 'zod';
import { pluginHostEventKind, type AppendEventInput } from '@keeco/session';

const evidenceSchema = z.object({
  report: z.object({
    title: z.string().min(1).max(300),
    items: z
      .array(
        z.object({
          title: z.string().max(500).optional(),
          text: z.string().min(1).max(20000),
          sources: z.array(z.string().max(100)).max(30)
        })
      )
      .min(1)
      .max(20)
  }),
  articles: z
    .array(
      z.object({
        id: z.string().min(1).max(100).optional(),
        source: z.string().min(1).max(200).optional(),
        images: z.array(z.object({ artifact_id: z.uuidv7().optional() })).max(30),
        pending_images: z.array(z.string().max(2048)).max(9).optional()
      })
    )
    .max(30)
});

const brief = z.object({
  partial: z.literal(false),
  mediaType: z.literal('text/markdown').optional(),
  artifactId: z.uuidv7(),
  evidenceId: z.uuidv7()
});

/** A per-dispatch read set, rooted in a host-authored event of the original session. */
export function createPluginBriefContext(ports: {
  events(): Promise<AppendEventInput[]>;
  installationId: string;
  legacyKnowledgeBrief(runId: string, callId: string): Promise<boolean>;
  read(id: string): Promise<{ mediaType: string; content: Buffer }>;
}) {
  let allowed = new Set<string>();
  let selected: { briefId: string; evidenceId: string } | undefined;
  const locate = async () => {
    const events = await ports.events();
    for (const event of [...events].reverse()) {
      if (pluginHostEventKind(event) !== 'delivery') continue;
      const payload = event.payload as Record<string, unknown>;
      const legacy = event.type === 'application.delivery';
      const data = legacy
        ? brief.extend({ name: z.literal('知识订阅') }).safeParse(payload.applicationDelivery)
        : brief
            .extend({
              packageKey: z.literal('knowledge-subscription'),
              installationId: z.literal(ports.installationId),
              operation: z.literal('knowledge.brief')
            })
            .safeParse(payload.pluginDelivery);
      if (!data.success) continue;
      if (legacy && !(await ports.legacyKnowledgeBrief(event.source.id, String(payload.callId))))
        continue;
      return { briefId: data.data.artifactId, evidenceId: data.data.evidenceId };
    }
    throw new Error('app_host_brief_context_missing');
  };
  return {
    async context() {
      selected = await locate();
      const brief = await ports.read(selected.briefId);
      const evidence = await ports.read(selected.evidenceId);
      if (
        brief.mediaType !== 'text/markdown' ||
        evidence.mediaType !== 'application/json' ||
        evidence.content.length > 1000000
      )
        throw new Error('app_host_brief_context_invalid');
      const parsed = evidenceSchema.parse(JSON.parse(evidence.content.toString('utf8')));
      const imageIds = [
        ...new Set(
          parsed.articles.flatMap((a) =>
            a.images.flatMap((i) => (i.artifact_id ? [i.artifact_id] : []))
          )
        )
      ].slice(0, 20);
      if (!imageIds.length) throw new Error('app_host_brief_images_missing');
      // Pending candidate URLs the brief pass skipped; the video pass may
      // re-download up to the remaining host image budget.
      const pendingImages = parsed.articles.flatMap((a) => a.pending_images ?? []);
      // Real outlet names behind the report's S1/S2… citation ids, so the
      // video narration can attribute news to actual sources.
      const sourceNames = Object.fromEntries(
        parsed.articles.flatMap((a) => (a.id && a.source ? [[a.id, a.source]] : []))
      );
      allowed = new Set([selected.briefId, selected.evidenceId, ...imageIds]);
      return { ...selected, report: parsed.report, imageIds, pendingImages, sourceNames };
    },
    async read(id: string) {
      if (!selected || !allowed.has(id)) throw new Error('app_host_artifact_scope_denied');
      const current = await locate();
      if (current.briefId !== selected.briefId || current.evidenceId !== selected.evidenceId)
        throw new Error('app_host_brief_context_changed');
      const artifact = await ports.read(id);
      if (artifact.content.length > 4000000) throw new Error('app_host_artifact_size_limit');
      return { id, mime: artifact.mediaType, body: artifact.content.toString('base64') };
    }
  };
}
