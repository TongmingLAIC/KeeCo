import { z } from 'zod';
import { ASSET_I18N_NAMESPACE } from './asset-localization.js';

export function isPluginReferenceUrl(value: string): boolean {
  if (!/^https?:\/\/[^/\s\\]/iu.test(value) || /[\s\\]/u.test(value) || !URL.canParse(value))
    return false;
  const url = new URL(value);
  return !!url.hostname && !url.username && !url.password;
}

export const pluginReferencesSchema = z
  .array(
    z.strictObject({
      url: z.string().max(4096).refine(isPluginReferenceUrl),
      label: z.string().max(256).regex(/\S/u).optional()
    })
  )
  .max(64);
export type PluginReference = z.infer<typeof pluginReferencesSchema>[number];

const resourceReferences = z.record(z.string(), pluginReferencesSchema).optional();
const extension = z.object({
  extensions: z
    .object({
      [ASSET_I18N_NAMESPACE]: z.object({ references: resourceReferences }).optional()
    })
    .optional()
});

export function documentPluginReferences(manifest: Record<string, unknown>) {
  return extension.safeParse(manifest).data?.extensions?.[ASSET_I18N_NAMESPACE]?.references;
}

export function releasePluginReferences(release: {
  originalManifest: Record<string, unknown>;
  components: readonly { kind: string; descriptor?: Record<string, unknown> }[];
}) {
  const host = release.components.find((part) => part.kind === 'bundle-host');
  return (
    resourceReferences.safeParse(host?.descriptor?.references).data ??
    documentPluginReferences(release.originalManifest) ??
    {}
  );
}
