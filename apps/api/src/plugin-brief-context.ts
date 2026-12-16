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
    .max(30),
  // CDN hosts the allowlist refused during the brief, each with the custom
  // sources whose images live there. Absent on briefs made before this field.
  refusedImageHosts: z.record(z.string().min(1).max(253), z.array(z.string().max(200))).optional()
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
      // Which article owns which picture, so the video can put a story's own
      // picture under its narration. Articles without an id have no owner.
      const articleImages: Record<string, string[]> = {};
      for (const article of parsed.articles) {
        if (!article.id) continue;
        const owned = article.images.flatMap((i) => (i.artifact_id ? [i.artifact_id] : []));
        if (owned.length) articleImages[article.id] = owned;
      }
      // Pending candidate URLs the brief pass skipped; the video pass may
      // re-download up to the remaining host image budget.
      const pendingImages = parsed.articles.flatMap((a) => a.pending_images ?? []);
      // A brief with no published picture can still become a video when it left
      // candidate URLs behind: the video pass re-downloads them under the CDN
      // allowlist as it is now, which may have admitted the host since the
      // brief ran. Only a brief with neither is refused outright.
      if (!imageIds.length && !pendingImages.length)
        throw new Error('app_host_brief_images_missing');
      // Which article (and so which source) each pending URL came from, so a
      // host the video pass sees refused can be attributed to its source even
      // when the brief did not record that host itself.
      const pendingImageSources: Record<string, string> = {};
      const pendingImageArticles: Record<string, string> = {};
      for (const article of parsed.articles) {
        const source = article.source;
        for (const url of article.pending_images ?? []) {
          if (source && !(url in pendingImageSources)) pendingImageSources[url] = source;
          if (article.id && !(url in pendingImageArticles)) pendingImageArticles[url] = article.id;
        }
      }
      // Real outlet names behind the report's S1/S2… citation ids, so the
      // video narration can attribute news to actual sources.
      const sourceNames = Object.fromEntries(
        parsed.articles.flatMap((a) => (a.id && a.source ? [[a.id, a.source]] : []))
      );
      allowed = new Set([selected.briefId, selected.evidenceId, ...imageIds]);
      return {
        ...selected,
        report: parsed.report,
        imageIds,
        // Absent on briefs made before these fields, like refusedImageHosts.
        ...(Object.keys(articleImages).length && { articleImages }),
        pendingImages,
        pendingImageSources,
        ...(Object.keys(pendingImageArticles).length && { pendingImageArticles }),
        sourceNames,
        refusedImageHosts: parsed.refusedImageHosts ?? {}
      };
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
