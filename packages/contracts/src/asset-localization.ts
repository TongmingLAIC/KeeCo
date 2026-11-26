import { z } from 'zod';

export const ASSET_SOURCE_TEXT = Symbol('asset-source-text');
/** Read/migration input only. New assets store scalar fields plus AssetI18n. */
export type LocalizedText = { zh?: string | undefined; en?: string | undefined };
export type AssetText = string | LocalizedText;
const first = (...values: (string | undefined)[]) => values.find((value) => value?.trim()) ?? '';
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
// Grandfathered BCP-47 tags accepted by localeSchema that Intl.getCanonicalLocales rejects.
const grandfatheredLocales = new Map([
  ['en-gb-oed', 'en-GB-oed'],
  ['zh-min', 'zh-min'],
  ['zh-min-nan', 'zh-min-nan'],
  ['no-bok', 'no-bok'],
  ['no-nyn', 'no-nyn'],
  ['sgn-be-fr', 'sgn-BE-FR'],
  ['sgn-be-nl', 'sgn-BE-NL'],
  ['sgn-ch-de', 'sgn-CH-DE']
]);
// IANA Language Subtag Registry macrolanguage -> exact 258 registered extlang subtags.
const extlangsByMacrolanguage: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  Object.entries({
    zh: 'cdo cjy cmn cnp cpx csp czh czo gan hak hnm hsn luh lzh mnp nan sjc wuu yue',
    ar: 'aao abh abv acm acq acw acx acy adf aeb aec afb ajp apc apd arb arq ars ary arz auz avl ayh ayl ayn ayp bbz pga shu ssh',
    ms: 'bjn btj bve bvu coa dup hji jak jax kvb kvr kxd lce lcf liw max meo mfa mfb min mqg msi mui orn ors pel pse tmw urk vkk vkt xmm zlm zmi zsm',
    sw: 'swc swh',
    uz: 'uzn uzs',
    kok: 'gom knn',
    lv: 'ltg lvs',
    sgn: 'ads aed aen afg ajs ase asf asp asq asw bfi bfk bog bqn bqy bvl bzs cds csc csd cse csf csg csl csn csq csr csx doq dse dsl dsz dyl ecs ehs esl esn eso eth fcs fse fsl fss gds gse gsg gsm gss gus hab haf hds hks hos hps hsh hsl icl iks ils inl ins ise isg isr jcs jhs jks jls jos jsl jus kgi kvk lbs lgs lls lsb lsc lsg lsl lsn lso lsp lst lsv lsw lsy lws mdl mfs mre msd msr mzc mzg mzy nbs ncs nsi nsl nsp nsr nzs okl pgz pks prl prz psc psd psg psl pso psp psr pys rib rms rnb rsi rsl rsm rsn sdl sfb sfs sgg sgx slf sls sqk sqs sqx ssp ssr svk swl syy szs tse tsm tsq tss tsy tza ugn ugy ukl uks vgt vsi vsl vsv wbs xki xml xms yds ygs yhs ysl ysm zhk zib zsl'
  }).map(([macrolanguage, extlangs]) => [macrolanguage, new Set(extlangs.split(' '))])
);

function canonicalizeBcp47(normalized: string): string | undefined {
  const grandfathered = grandfatheredLocales.get(normalized.toLowerCase());
  if (grandfathered) return grandfathered;
  try {
    return Intl.getCanonicalLocales(normalized)[0];
  } catch {
    // BCP-47 extended-language tags (e.g. zh-yue-Hant-HK) canonicalize by dropping the macrolanguage prefix.
    const parts = normalized.split('-');
    if (
      parts.length >= 2 &&
      extlangsByMacrolanguage.get(parts[0]!.toLowerCase())?.has(parts[1]!.toLowerCase())
    ) {
      try {
        return Intl.getCanonicalLocales(parts.slice(1).join('-'))[0];
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

// Canonicalizing a language code is pure and independent of asset/permission state.
// Bound both key length and count; never cache mutable metadata or translated fields.
const canonicalLocales = new Map<string, string>();
const canonicalLocaleLimit = 128;
export function assetLocale(language: string): string {
  const cacheable = language.length <= 64;
  const cached = cacheable ? canonicalLocales.get(language) : undefined;
  if (cached !== undefined) return cached;
  const normalized = language.replaceAll('_', '-');
  const locale = canonicalizeBcp47(normalized) ?? language;
  if (cacheable) {
    if (canonicalLocales.size >= canonicalLocaleLimit)
      canonicalLocales.delete(canonicalLocales.keys().next().value!);
    canonicalLocales.set(language, locale);
  }
  return locale;
}
const localeSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/);
const assetI18nMessageKeySchema = z
  .string()
  .min(1)
  .max(500)
  .refine((key) => !['__proto__', 'constructor', 'prototype'].includes(key));
const assetI18nMessagesSchema = z.record(assetI18nMessageKeySchema, z.string().max(128 * 1024));
/** Public schemas must also be usable as tool JSON Schema (no transforms). */
export const assetI18nSchema = z.strictObject({
  defaultLocale: localeSchema,
  translations: z.record(localeSchema, assetI18nMessagesSchema)
});
export type AssetI18n = z.infer<typeof assetI18nSchema>;
export function normalizeAssetI18n(value: unknown): AssetI18n {
  const input = record(value);
  const locales = record(input?.translations);
  if (!input || !locales) return assetI18nSchema.parse(value);
  const translations = new Map<string, Map<string, string>>();
  for (const [locale, messages] of Object.entries(locales)) {
    const rawMessages = record(messages);
    const filteredEntries = rawMessages
      ? Object.entries(rawMessages).filter(([, text]) => text !== undefined)
      : undefined;
    if (filteredEntries) {
      for (const [field] of filteredEntries) assetI18nMessageKeySchema.parse(field);
    }
    const validMessages = assetI18nMessagesSchema.parse(
      filteredEntries ? Object.fromEntries(filteredEntries) : messages
    );
    const canonical = assetLocale(locale);
    localeSchema.parse(canonical);
    const next = translations.get(canonical) ?? new Map<string, string>();
    for (const [field, text] of Object.entries(validMessages)) {
      const existing = next.get(field);
      if (existing !== undefined && existing.trim() !== '' && text.trim() === '') continue;
      next.set(field, text);
    }
    translations.set(canonical, next);
  }
  return assetI18nSchema.parse({
    ...input,
    defaultLocale:
      typeof input.defaultLocale === 'string'
        ? assetLocale(input.defaultLocale)
        : input.defaultLocale,
    translations: Object.fromEntries(
      [...translations.entries()].map(([locale, fields]) => [locale, Object.fromEntries(fields)])
    )
  });
}
function optionalAssetI18n(value: unknown): AssetI18n | undefined {
  try {
    return normalizeAssetI18n(value);
  } catch {
    return undefined;
  }
}
export const localizedTextSchema = (max = 8000) =>
  z.strictObject({
    zh: z.string().max(max).optional(),
    en: z.string().max(max).optional()
  });
/** Historical readers only; canonical writes use scalar fields and i18n. */
export const compatibleTextSchema = (max = 8000) =>
  z.union([z.string().max(max), localizedTextSchema(max)]);
export const assetLocalizationShape = {
  name: z.string().max(200).optional(),
  label: z.string().max(200).optional(),
  description: z
    .string()
    .max(128 * 1024)
    .optional(),
  summary: z.string().max(8000).optional(),
  i18n: assetI18nSchema.optional()
};
export const assetLocalizationSchema = z.strictObject(assetLocalizationShape);
export type AssetLocalization = z.infer<typeof assetLocalizationSchema>;

export type LocaleTagLists = Record<string, string[]>;

/** A count marks an entire locale-specific list, including an explicitly empty one. */
export function assetTagLists(i18n: AssetI18n | undefined): LocaleTagLists | undefined {
  const lists: [string, string[]][] = [];
  for (const [locale, messages] of Object.entries(i18n?.translations ?? {})) {
    const count = Number(messages['tags.count']);
    if (!Number.isSafeInteger(count) || count < 0 || count > Object.keys(messages).length) continue;
    const labels = Array.from({ length: count }, (_, i) => messages['tags.' + i]);
    if (labels.every((label): label is string => typeof label === 'string'))
      lists.push([locale, labels]);
  }
  return lists.length ? Object.fromEntries(lists) : undefined;
}

export function tagListForLanguage(
  lists: LocaleTagLists,
  language: string,
  defaultLocale = 'zh-CN'
) {
  const candidates = [...localeCandidates(language), defaultLocale, 'zh-CN', 'en'];
  const locale =
    candidates.find((key) => Object.hasOwn(lists, key)) ?? Object.keys(lists).sort()[0];
  return locale ? lists[locale]! : [];
}

/** Category values stay in the source locale so language changes preserve filters. */
export function localizedAssetTags(
  value: unknown,
  language: string
): Array<{ value: string; label: string }> {
  const source = sourceOf(value);
  const i18n = optionalAssetI18n(source.i18n);
  if (i18n) {
    const lists = assetTagLists(i18n);
    if (lists)
      return tagListForLanguage(lists, language, i18n.defaultLocale).map((label) => ({
        value: label,
        label
      }));
  }
  const defaults = i18n?.translations[i18n.defaultLocale] ?? {};
  const fields = Object.keys(defaults)
    .filter((key) => /^tags\.\d+$/.test(key))
    .sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)));
  const tags = fields.length
    ? fields.map((field) => ({ field, text: defaults[field] ?? '' }))
    : Array.isArray(source.tags)
      ? source.tags.flatMap((tag, index) =>
          typeof tag === 'string' ? [{ field: `tags.${index}`, text: tag }] : []
        )
      : [];
  const seen = new Set<string>();
  return tags.flatMap(({ field, text }) => {
    const key = text.trim();
    if (!key || seen.has(key)) return [];
    seen.add(key);
    return [{ value: key, label: localizedAssetField(value, field, language, key) }];
  });
}
export type AssetPresentation = {
  name?: AssetText | undefined;
  label?: AssetText | undefined;
  description?: AssetText | undefined;
  summary?: AssetText | undefined;
  displayName?: AssetText | undefined;
  title?: AssetText | undefined;
  i18n?: AssetI18n | undefined;
};
const fields = ['name', 'label', 'description', 'summary'] as const;
type AssetField = (typeof fields)[number];
function sourceOf(value: unknown): Record<string, unknown> {
  const source = record(value) ?? {};
  return record((value as { [ASSET_SOURCE_TEXT]?: unknown } | null)?.[ASSET_SOURCE_TEXT]) ?? source;
}
function localeCandidates(language: string): string[] {
  const locale = assetLocale(language);
  return [...new Set([locale, locale.split('-')[0]!])];
}
function translation(
  i18n: AssetI18n | undefined,
  language: string,
  field: string,
  fallbackField?: string
): string {
  if (!i18n) return '';
  for (const locale of localeCandidates(language)) {
    const aliases = fallbackField
      ? [field, fallbackField]
      : field === 'displayName'
        ? [field, 'name']
        : [field];
    for (const key of aliases) {
      const value = i18n.translations[locale]?.[key];
      if (value?.trim()) return value;
    }
  }
  return '';
}
/** Legacy leaf reader. Canonical assets must use localizedAssetField with their owner. */
export function localizedText(
  value: AssetText | undefined,
  language = 'zh-CN',
  original?: string
): string {
  if (typeof value === 'string') return first(value, original);
  const locale = assetLocale(language).split('-')[0];
  return first(
    locale === 'en' ? value?.en : locale === 'zh' ? value?.zh : undefined,
    value?.zh,
    original,
    value?.en
  );
}
function mergeI18n(
  base: AssetI18n | undefined,
  next: AssetI18n | undefined
): AssetI18n | undefined {
  if (!base) return next ? structuredClone(next) : undefined;
  if (!next) return structuredClone(base);
  const translations = structuredClone(base.translations);
  for (const [locale, messages] of Object.entries(next.translations))
    translations[locale] = { ...translations[locale], ...messages };
  return { defaultLocale: next.defaultLocale, translations };
}
const legacyLocaleTag = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/;

function parseLegacyLocaleKey(rawKey: string): string | undefined {
  const normalized = rawKey.replaceAll('_', '-');
  if (!legacyLocaleTag.test(normalized) || !localeSchema.safeParse(normalized).success)
    return undefined;
  const canonical = canonicalizeBcp47(normalized);
  return canonical && localeSchema.safeParse(canonical).success ? canonical : undefined;
}

/** Catalog and legacy field maps may carry full locale tags (zh-CN, en-US, en-GB, fr-FR);
 * canonicalize and preserve every valid locale tag while validating non-object or
 * unrecognized shapes strictly instead of coercing them to empty strings. */
function legacyLocalizedText(
  value: unknown,
  max: number
): {
  exactZh?: string | undefined;
  exactEn?: string | undefined;
  zh?: string | undefined;
  en?: string | undefined;
  translations: Record<string, string>;
  fallback: string;
} {
  const source = record(value);
  const proto = source ? Object.getPrototypeOf(source) : undefined;
  if (!source || (proto !== Object.prototype && proto !== null)) {
    localizedTextSchema(max).parse(source ? null : value);
    return { translations: {}, fallback: '' };
  }
  const translations: Record<string, string> = {};
  const textSchema = z.string().max(max);
  for (const [rawKey, rawText] of Object.entries(source)) {
    const locale = parseLegacyLocaleKey(rawKey);
    if (!locale) {
      localizedTextSchema(max).parse(value);
      return { translations: {}, fallback: '' };
    }
    if (rawText === undefined) continue;
    const text = textSchema.parse(rawText);
    const existing = translations[locale];
    if (
      existing === undefined ||
      (text.trim() !== '' && (existing.trim() === '' || rawKey === locale))
    )
      translations[locale] = text;
  }
  const pickNonBlank = (candidates: readonly string[], prefix?: string) => {
    for (const key of candidates) {
      if (Object.hasOwn(translations, key) && translations[key]!.trim()) return translations[key];
    }
    if (!prefix) return undefined;
    const matched = Object.keys(translations)
      .filter((key) => key.startsWith(prefix) && translations[key]!.trim())
      .sort()[0];
    return matched ? translations[matched] : undefined;
  };
  const exactZh =
    pickNonBlank(['zh-CN', 'zh']) ??
    (Object.hasOwn(translations, 'zh-CN')
      ? translations['zh-CN']
      : Object.hasOwn(translations, 'zh')
        ? translations.zh
        : undefined);
  const exactEn = Object.hasOwn(translations, 'en') ? translations.en : undefined;
  const zh =
    (exactZh?.trim() ? exactZh : undefined) ?? pickNonBlank(['zh-Hans', 'zh-Hans-CN', 'zh-SG']);
  const en = (exactEn?.trim() ? exactEn : undefined) ?? pickNonBlank(['en-US', 'en-GB'], 'en-');
  if (zh !== undefined && !translations['zh-CN']?.trim()) translations['zh-CN'] = zh;
  if (en !== undefined && !translations.en?.trim()) translations.en = en;
  const fallback = first(
    zh,
    en,
    ...Object.keys(translations)
      .sort()
      .map((key) => translations[key])
  );
  return {
    ...(exactZh !== undefined ? { exactZh } : {}),
    ...(exactEn !== undefined ? { exactEn } : {}),
    ...(zh !== undefined ? { zh } : {}),
    ...(en !== undefined ? { en } : {}),
    translations,
    fallback
  };
}
/** Normalize mutable input. Existing scalar source fields are never replaced by translations. */
export function assetLocalization<T>(
  value: T
): AssetLocalization &
  (T extends { name: AssetText } ? { name: string } : unknown) &
  (T extends { description: AssetText } ? { description: string } : unknown) &
  (T extends { summary: AssetText } ? { summary: string } : unknown) &
  (T extends { label: AssetText } ? { label: string } : unknown);
export function assetLocalization(value: unknown): AssetLocalization {
  if (value == null) return {};
  if (!record(value)) throw new TypeError('Asset metadata must be an object');
  const input = sourceOf(value);
  const original = record(input.originalText) ?? {};
  const result: AssetLocalization = {};
  let i18n = input.i18n === undefined ? undefined : normalizeAssetI18n(input.i18n);
  const legacy: AssetI18n = { defaultLocale: 'zh-CN', translations: {} };
  for (const field of fields) {
    const raw = input[field] ?? original[field];
    const old =
      raw !== undefined && typeof raw !== 'string'
        ? legacyLocalizedText(raw, 128 * 1024)
        : undefined;
    if (old) {
      for (const [locale, text] of Object.entries(old.translations)) {
        (legacy.translations[locale] ??= {})[field] = text;
      }
    }
    const explicitZh = input[field + 'Zh'];
    const explicitEn = input[field + 'En'];
    for (const [exactKey, fallbackKey, explicit, locale] of [
      ['exactZh', 'zh', explicitZh, 'zh-CN'],
      ['exactEn', 'en', explicitEn, 'en']
    ] as const) {
      const explicitText = typeof explicit === 'string' && explicit.trim() ? explicit : undefined;
      const exactText = old?.[exactKey];
      const text =
        exactText !== undefined && exactText.trim() !== ''
          ? exactText
          : (explicitText ??
            old?.[fallbackKey] ??
            exactText ??
            (typeof explicit === 'string' ? explicit : undefined) ??
            explicit);
      if (text !== undefined) {
        if (typeof text !== 'string') throw new TypeError('Invalid localized text');
        (legacy.translations[locale] ??= {})[field] = text;
      }
    }
    if (raw !== undefined || explicitZh !== undefined || explicitEn !== undefined) {
      result[field] =
        typeof raw === 'string'
          ? raw
          : first(
              old?.exactZh,
              typeof explicitZh === 'string' ? explicitZh : undefined,
              old?.zh,
              old?.exactEn,
              typeof explicitEn === 'string' ? explicitEn : undefined,
              old?.en,
              old?.fallback
            );
    }
  }
  if (Object.keys(legacy.translations).length) i18n = mergeI18n(legacy, i18n);
  if (i18n) {
    result.i18n = i18n;
  }
  return result;
}
/** Partial translations preserve other locales and do not overwrite established source fields. */
export function mergeAssetLocalization(current: unknown, patch: unknown): AssetLocalization {
  const base = assetLocalization(current),
    next = assetLocalization(patch),
    raw = sourceOf(patch);
  const result = { ...base, ...next };
  for (const field of fields) {
    if (base[field] !== undefined && typeof raw[field] !== 'string') result[field] = base[field];
  }
  const nextI18n =
    next.i18n && !raw.i18n && !Object.keys(next.i18n.translations).length ? undefined : next.i18n;
  const i18n = mergeI18n(base.i18n, nextI18n);
  if (i18n) result.i18n = i18n;
  return result;
}
/** Rename equivalent presentation fields at a projection boundary, including every locale. */
export function projectAssetLocalization(
  value: unknown,
  aliases: Partial<Record<AssetField, AssetField>>
): AssetLocalization {
  const result = assetLocalization(value);
  for (const [target, source] of Object.entries(aliases) as [AssetField, AssetField][]) {
    // An independently authored target must retain its own fallback semantics.
    if (result[target] !== undefined && result[target] !== result[source]) continue;
    if (result[source] !== undefined) result[target] = result[source];
    if (result.i18n)
      for (const messages of Object.values(result.i18n.translations)) {
        if (messages[target] === undefined && messages[source] !== undefined)
          messages[target] = messages[source]!;
      }
  }
  return result;
}
/** Client language → configured language → standard scalar field. Blank translations fall through. */
export function localizedAssetField(
  asset: unknown,
  field: string,
  language = 'zh-CN',
  fallback?: string
): string {
  const raw = sourceOf(asset);
  const canonical = fields.includes(field as AssetField) ? assetLocalization(raw) : raw;
  const i18n = optionalAssetI18n(canonical.i18n);
  const base = canonical[field as keyof typeof canonical];
  const alias =
    field === 'summary' && (!raw.summary || raw.summary === raw.description)
      ? 'description'
      : undefined;
  return first(
    translation(i18n, language, field, alias),
    i18n ? translation(i18n, i18n.defaultLocale, field, alias) : undefined,
    typeof base === 'string' ? base : localizedText(base as AssetText | undefined, language),
    fallback,
    field === 'name'
      ? first(
          ...['key', 'packageKey', 'modelId', 'id'].map((key) =>
            typeof raw[key] === 'string' ? (raw[key] as string) : undefined
          )
        )
      : undefined
  );
}
export function localizedAsset(asset: AssetPresentation, language: string) {
  return {
    name: localizedAssetField(
      asset,
      'name',
      language,
      first(
        localizedAssetField(asset, 'displayName', language),
        localizedAssetField(asset, 'title', language)
      )
    ),
    description: localizedAssetField(
      asset,
      'description',
      language,
      localizedAssetField(asset, 'summary', language)
    ),
    summary: localizedAssetField(asset, 'summary', language)
  };
}
export function assetSearchText(asset: AssetPresentation): string {
  const data = assetLocalization(asset);
  return [
    data.name,
    data.label,
    data.description,
    data.summary,
    localizedText(asset.displayName),
    localizedText(asset.title),
    ...Object.values(data.i18n?.translations ?? {}).flatMap(Object.values)
  ]
    .filter(Boolean)
    .join(' ')
    .toLocaleLowerCase();
}
/** KeeCo client namespace; extension fields never alter standard manifest fields. */
export const ASSET_I18N_NAMESPACE = 'cn.ac.tlaic.keeco';
/** Display adaptation only. Never call while deciding whether a core protocol manifest is valid. */
export function documentAssetLocalization(value: unknown): AssetLocalization {
  const doc = record(value);
  if (!doc) return {};
  const extensions = record(doc.extensions);
  const extension = record(extensions?.[ASSET_I18N_NAMESPACE]);
  const metadata = record(doc.metadata);
  let skillI18n: unknown;
  const encoded = metadata?.[`${ASSET_I18N_NAMESPACE}.i18n`];
  if (typeof encoded === 'string') {
    try {
      skillI18n = JSON.parse(encoded);
    } catch {
      /* Invalid optional display data falls back to standard fields. */
    }
  }
  const parsedInline = optionalAssetI18n(doc.$schema ? undefined : (doc.i18n ?? skillI18n));
  let data = assetLocalization({
    name: doc.name,
    description: doc.description,
    summary: doc.summary,
    ...(parsedInline ? { i18n: parsedInline } : {})
  });
  if (extension?.i18n) {
    const parsed = optionalAssetI18n(extension.i18n);
    if (parsed) data = mergeAssetLocalization(data, { i18n: parsed });
  }
  return data;
}
/** A plugin's single dictionary can also name its components without changing protocol identity. */
export function componentAssetLocalization(
  manifest: unknown,
  kind: 'skills' | 'tools' | 'agents' | 'servers',
  name: string,
  standard: unknown
): AssetLocalization {
  const base = documentAssetLocalization(standard);
  const i18n = documentAssetLocalization(manifest).i18n;
  if (!i18n) return base;
  const prefix = `${kind}.${name}.`;
  const translations = Object.fromEntries(
    Object.entries(i18n.translations).map(([locale, messages]) => [
      locale,
      Object.fromEntries(
        Object.entries(messages)
          .filter(([key]) => key.startsWith(prefix))
          .map(([key, text]) => [key.slice(prefix.length), text])
      )
    ])
  );
  if (!Object.values(translations).some((messages) => Object.keys(messages).length)) return base;
  return mergeAssetLocalization(base, {
    i18n: { defaultLocale: i18n.defaultLocale, translations }
  });
}
/** Verification preserves historical bytes. Do not use to create new mutable catalog data. */
export function historicalAssetLocalization(
  value: unknown
): AssetLocalization & Record<string, unknown> {
  const input = record(value) ?? {},
    result: Record<string, unknown> = {};
  for (const field of ['nameZh', 'nameEn', 'descriptionZh', 'descriptionEn', 'originalText'])
    if (input[field] !== undefined) result[field] = input[field];
  for (const field of fields) {
    if (input[field] && (typeof input[field] === 'object' || input.i18n))
      result[field] = input[field];
  }
  if (input.i18n !== undefined) result.i18n = input.i18n;
  return result as AssetLocalization & Record<string, unknown>;
}
/** Mutable records only. Owner-level storage migration backs up genuine user data. */
export function migrateAssetRecord<T extends object>(value: T): T & AssetLocalization {
  const raw = value as Record<string, unknown>;
  const result = {
    ...value,
    ...assetLocalization({
      ...raw,
      ...(raw.name === undefined && raw.displayName !== undefined ? { name: raw.displayName } : {})
    })
  } as T & AssetLocalization;
  for (const key of [
    'nameZh',
    'nameEn',
    'descriptionZh',
    'descriptionEn',
    'labelZh',
    'labelEn',
    'summaryZh',
    'summaryEn',
    'originalText',
    'displayName'
  ])
    delete (result as Record<string, unknown>)[key];
  return result;
}
/** Migrate an owned presentation object, preserving its scalar fields and translation context. */
export function migratePresentation<T extends object>(
  value: T,
  keys: readonly string[]
): T & { i18n?: AssetI18n } {
  const result = structuredClone(value) as T & { i18n?: AssetI18n };
  const raw = result as Record<string, unknown>;
  let i18n = raw.i18n === undefined ? undefined : normalizeAssetI18n(raw.i18n);
  for (const key of keys) {
    if (raw[key] === undefined || typeof raw[key] === 'string') continue;
    const old = legacyLocalizedText(raw[key], 128 * 1024);
    const translations: AssetI18n['translations'] = Object.fromEntries(
      Object.entries(old.translations).map(([locale, text]) => [locale, { [key]: text }])
    );
    i18n = mergeI18n({ defaultLocale: 'zh-CN', translations }, i18n);
    raw[key] = old.fallback;
  }
  if (i18n) result.i18n = i18n;
  return result;
}
export function migrateAssetDocument<T>(value: T): T {
  if (!record(value)) return value;
  const result = structuredClone(value) as Record<string, unknown>;
  if (record(result.metadata)) result.metadata = migrateAssetRecord(result.metadata as object);
  if (record(result.conversation)) {
    const conversation = migratePresentation(result.conversation as Record<string, unknown>, [
      'greeting'
    ]);
    // Suggested questions are content; the owning conversation carries their display translations.
    if (Array.isArray(conversation.suggestedQuestions)) {
      const entries = conversation.suggestedQuestions;
      entries.forEach((text, index) => {
        if (typeof text === 'string') return;
        const key = `suggestedQuestions.${index}`;
        const migrated = migratePresentation({ [key]: text, i18n: conversation.i18n }, [key]);
        entries[index] = migrated[key];
        if (migrated.i18n) conversation.i18n = migrated.i18n;
      });
    }
    result.conversation = conversation;
  }
  const graph = record(result.graph);
  if (Array.isArray(graph?.nodes))
    graph.nodes = graph.nodes.map((node) => migratePresentation(node, ['displayName']));
  const experience = record(result.experience);
  if (Array.isArray(experience?.surfaces))
    experience.surfaces = experience.surfaces.map((surface) =>
      migratePresentation(surface, ['title'])
    );
  const visitSchema = (value: unknown): void => {
    const schema = record(value);
    if (!schema) return;
    if (record(schema.presentation)) {
      const presentation = migratePresentation(schema.presentation as Record<string, unknown>, [
        'label',
        'help',
        'placeholder'
      ]);
      if (Array.isArray(presentation.options))
        presentation.options = presentation.options.map((option) =>
          migratePresentation(option, ['label'])
        );
      schema.presentation = presentation;
    }
    if (record(schema.properties)) Object.values(schema.properties as object).forEach(visitSchema);
    if (schema.items) visitSchema(schema.items);
  };
  const visit = (owner: Record<string, unknown>): void => {
    for (const key of ['inputSchema', 'outputSchema', 'stateSchema']) visitSchema(owner[key]);
  };
  visit(result);
  if (graph) {
    visit(graph);
    if (Array.isArray(graph.nodes)) for (const node of graph.nodes) visit(node);
  }
  return result as T;
}
export function migrateToolDisplay<T extends object>(value: T) {
  const raw = value as Record<string, unknown>;
  const result = migratePresentation(
    {
      ...migrateAssetRecord(value),
      provider: raw.providerLabel ?? raw.provider ?? '',
      operation: raw.operationLabel ?? raw.operation ?? ''
    },
    ['provider', 'operation']
  );
  delete (result as Record<string, unknown>).providerLabel;
  delete (result as Record<string, unknown>).operationLabel;
  return result as Omit<typeof result, 'provider' | 'operation'> & {
    provider: string;
    operation: string;
  };
}
export function readSessionActivityText(value: unknown): unknown {
  if (!record(value)) return value;
  const result = migrateAssetRecord(value as Record<string, unknown>);
  if (record(result.toolDisplay))
    result.toolDisplay = migrateToolDisplay(result.toolDisplay as object);
  return result;
}
