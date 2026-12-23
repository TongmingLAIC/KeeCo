import { assetI18nSchema, type AssetI18n } from '@keeco/contracts';
import { z } from 'zod';
import { parseDocument } from 'yaml';
import { parseAgentSkill } from '@keeco/imports';

/** Community repackages under its publication slug, which is independent of the skill's original name. */
export function parseCommunitySkill(bytes: Uint8Array) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) throw new Error('SKILL.md requires YAML frontmatter');
  const document = parseDocument(match[1]!, { uniqueKeys: true });
  if (document.errors.length || document.warnings.length)
    throw new Error('Invalid skill frontmatter');
  const metadata: unknown = document.toJS({ maxAliasCount: 32 });
  const name = z.object({ name: z.string().min(1).max(64) }).parse(metadata).name;
  return parseAgentSkill(bytes, name);
}

export const hubOperatingSystems = ['darwin', 'win32', 'linux', 'android', 'ios'] as const;
export const hubClientTypes = ['desktop', 'web', 'mobile'] as const;
export const hubTargetSchema = z.strictObject({
  operatingSystem: z.enum(hubOperatingSystems),
  clientType: z.enum(hubClientTypes)
});
export type HubTarget = z.infer<typeof hubTargetSchema>;
export const hubCompatibilitySchema = z.object({
  operatingSystems: z.array(z.enum(hubOperatingSystems)).optional(),
  clientTypes: z.array(z.enum(hubClientTypes)).optional()
});
export type HubCompatibility = z.infer<typeof hubCompatibilitySchema>;

/** Absent or incomplete declarations are unknown, never a compatibility guarantee. */
export function hubCompatibility(
  value: unknown,
  target: HubTarget
): 'compatible' | 'incompatible' | 'unknown' {
  const parsed = hubCompatibilitySchema.safeParse(value);
  if (!parsed.success) return 'unknown';
  const { operatingSystems, clientTypes } = parsed.data;
  if (
    (operatingSystems?.length && !operatingSystems.includes(target.operatingSystem)) ||
    (clientTypes?.length && !clientTypes.includes(target.clientType))
  )
    return 'incompatible';
  return operatingSystems?.length && clientTypes?.length ? 'compatible' : 'unknown';
}

/** The community locale map and KeeCo envelope have independent wire formats. */
export function communityI18n(value: unknown): AssetI18n | undefined {
  const native = assetI18nSchema.safeParse(value);
  if (native.success) return native.data;
  const envelope = z
    .object({ defaultLocale: z.string(), translations: z.unknown() })
    .safeParse(value);
  const locales = z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .safeParse(envelope.success ? envelope.data.translations : value);
  if (!locales.success || !Object.keys(locales.data).length) return undefined;
  const result = assetI18nSchema.safeParse({
    defaultLocale: envelope.success
      ? envelope.data.defaultLocale
      : locales.data['zh-CN']
        ? 'zh-CN'
        : Object.keys(locales.data)[0],
    translations: Object.fromEntries(
      Object.entries(locales.data).map(([locale, fields]) => [
        locale,
        Object.fromEntries(
          Object.entries(fields).flatMap(([key, text]) =>
            typeof text === 'string'
              ? [[key, text]]
              : key === 'tags' && Array.isArray(text)
                ? text.flatMap((tag, index) =>
                    typeof tag === 'string' ? [[`tags.${index}`, tag]] : []
                  )
                : []
          )
        )
      ])
    )
  });
  return result.success ? result.data : undefined;
}

export const communityI18nWire = z.unknown().transform(communityI18n);

export const hubVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/** Only ordered SemVer releases are upgrades; different opaque labels are not. */
export function hubVersionIsNewer(candidate: string, current: string): boolean {
  const a = hubVersionPattern.exec(candidate),
    b = hubVersionPattern.exec(current);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) {
    if (BigInt(a[i]!) !== BigInt(b[i]!)) return BigInt(a[i]!) > BigInt(b[i]!);
  }
  if (!a[4] || !b[4]) return Boolean(!a[4] && b[4]);
  const left = a[4].split('.'),
    right = b[4].split('.');
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i],
      y = right[i];
    if (x === y) continue;
    if (x === undefined || y === undefined) return y === undefined;
    const xn = /^\d+$/.test(x),
      yn = /^\d+$/.test(y);
    if (xn && yn) return BigInt(x) > BigInt(y);
    if (xn !== yn) return yn;
    return x > y;
  }
  return false;
}
