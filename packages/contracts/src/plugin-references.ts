import { z } from 'zod';
import { ASSET_I18N_NAMESPACE, assetI18nSchema } from './asset-localization.js';
import { pluginPackagePathSchema } from './plugin-definition.js';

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

/** A package-relative document its author presents on the detail page. The English
 * variant of a Markdown document is read from en/<path> when the package ships one. */
export const pluginDocumentDeclarationSchema = z.strictObject({
  path: z
    .string()
    .min(1)
    .max(1024)
    .refine(
      (path) => pluginPackagePathSchema.safeParse(path).success && /\.(?:md|json)$/i.test(path),
      '期望包内受约束的 Markdown 或 JSON 文档'
    ),
  title: z.string().trim().min(1).max(256).optional(),
  i18n: assetI18nSchema.optional()
});
export type PluginDocumentDeclaration = z.infer<typeof pluginDocumentDeclarationSchema>;
const resourceDocuments = z.record(z.string(), z.array(pluginDocumentDeclarationSchema).max(32));
const documentsExtension = z.object({
  extensions: z
    .object({
      [ASSET_I18N_NAMESPACE]: z.object({ documentation: resourceDocuments }).optional()
    })
    .optional()
});

export function documentPluginDocumentDeclarations(manifest: Record<string, unknown>) {
  return documentsExtension.safeParse(manifest).data?.extensions?.[ASSET_I18N_NAMESPACE]
    ?.documentation;
}

export function releasePluginDocumentDeclarations(release: {
  originalManifest: Record<string, unknown>;
  components: readonly { kind: string; descriptor?: Record<string, unknown> }[];
}) {
  const host = release.components.find((part) => part.kind === 'bundle-host');
  return (
    resourceDocuments.safeParse(host?.descriptor?.documentation).data ??
    documentPluginDocumentDeclarations(release.originalManifest) ??
    {}
  );
}
