import type { Fields, Json, ManifestResource } from '@keeco/imports/manifest';
import { isLocaleTagLists } from '@keeco/imports/manifest';
import { dereference, type Schema } from '@cfworker/json-schema';
import { assetLocale, normalizeAssetI18n, pluginPackagePathSchema } from '@keeco/contracts';

function fields(value: Json | undefined, location: string): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error(location + ': expected a mapping');
  return value;
}

function ordered(rows: Record<string, Fields> = {}) {
  return Object.entries(rows).sort((a, b) => Number(a[1].order ?? 0) - Number(b[1].order ?? 0));
}
function legacyManifestTags(tags: Record<string, Fields>) {
  return ordered(tags).map(([id, { order: _order, ...labels }]) => ({ id, labels }));
}

/** Compile one resource's display dictionary independently of owners, uses and UI language. */
export function manifestResourceDisplay(metadata: ManifestResource['metadata']) {
  const locales = new Map<string, Record<string, string>>();
  function add(locale: string, field: string, value: string | undefined) {
    if (!value) return;
    const key = assetLocale(locale);
    const messages = locales.get(key) ?? {};
    messages[field] = value;
    locales.set(key, messages);
  }
  for (const [locale, fields] of Object.entries(metadata.i18n ?? {})) {
    add(locale, 'name', fields.title);
    add(locale, 'description', fields.description);
    add(locale, 'developer', fields.developer);
    add(locale, 'source', fields.source);
  }
  const tags = metadata.tags;
  if (tags && isLocaleTagLists(tags)) {
    for (const [locale, labels] of Object.entries(tags)) {
      add(locale, 'tags.count', String(labels.length));
      labels.forEach((label, index) => add(locale, 'tags.' + index, label));
    }
  } else if (tags) {
    for (const [index, { id, labels }] of legacyManifestTags(tags).entries()) {
      add('und', 'tags.' + index, id);
      for (const [locale, label] of Object.entries(labels))
        if (typeof label === 'string') add(locale, 'tags.' + index, label);
    }
  }
  return {
    name: metadata.title ?? metadata.name,
    description: metadata.description ?? '',
    ...(metadata.developer ? { developer: metadata.developer } : {}),
    ...(metadata.source ? { source: metadata.source } : {}),
    ...(metadata.icon ? { icon: metadata.icon } : {}),
    ...(metadata.references ? { references: metadata.references } : {}),
    ...(metadata.documentation?.length
      ? {
          documentation: metadata.documentation.map(({ path, title, i18n }) => ({
            path,
            ...(title ? { title } : {}),
            ...(i18n && Object.keys(i18n).length
              ? { i18n: normalizeAssetI18n({ defaultLocale: 'und', translations: i18n }) }
              : {})
          }))
        }
      : {}),
    ...(locales.size
      ? {
          i18n: normalizeAssetI18n({
            defaultLocale: 'und',
            translations: Object.fromEntries(locales)
          })
        }
      : {})
  };
}
function sortedFields(value: Json, location: string) {
  return ordered(
    Object.fromEntries(
      Object.entries(fields(value, location)).map(([k, v]) => [k, fields(v, location)])
    )
  );
}
function translatedInput(value: Json, readJson: (path: string) => unknown, nested = false): Json {
  const schema = fields(value, 'input');
  if (typeof schema.$ref === 'string') {
    const [file, fragment] = schema.$ref.split('#');
    let part = readJson(pluginPackagePathSchema.parse(file)) as Json;
    const pointer = decodeURIComponent(fragment ?? '');
    if (/~(?:[^01]|$)/.test(pointer)) throw Error('Invalid JSON Pointer: ' + schema.$ref);
    for (const key of pointer.split('/').slice(1)) {
      const segment = key.replace(/~1/g, '/').replace(/~0/g, '~');
      if (!part || typeof part !== 'object' || !Object.hasOwn(part, segment))
        throw Error('Unresolved schema reference: ' + schema.$ref);
      part = (part as Fields)[segment]!;
    }
    if (typeof part !== 'boolean') {
      const selected = fields(part, schema.$ref);
      // The host receives the selected value as its own schema. A fragment must carry its dependencies.
      const lookup = dereference(structuredClone(selected) as Schema);
      for (const [location, node] of Object.entries(lookup)) {
        if (typeof node !== 'object') continue;
        for (const ref of [node.$ref, node.$recursiveRef]) {
          if (typeof ref !== 'string') continue;
          const url = new URL(ref, location);
          if (
            !Object.hasOwn(lookup, url.href.replace(/#$/, '')) ||
            (nested && !URL.canParse(String(selected.$id ?? '')))
          )
            throw Error(
              'Schema reference cannot be resolved in the emitted contract: ' +
                schema.$ref +
                ' → ' +
                ref
            );
        }
      }
    }
    return part;
  }
  const result = { ...schema };
  for (const [key, v] of Object.entries(schema)) {
    if (key === 'properties')
      result.properties = Object.fromEntries(
        Object.entries(fields(v, key)).map(([k, p]) => [k, translatedInput(p, readJson, true)])
      );
    if (key === 'requiredFields') {
      delete result.requiredFields;
      result.required = Object.keys(fields(v, key));
    }
    if (key === 'anyOfVariants') {
      delete result.anyOfVariants;
      result.anyOf = Object.values(fields(v, key)).map((p) => translatedInput(p, readJson, true));
    }
    if (key === 'dialect') {
      delete result.dialect;
      result.$schema = v;
    }
    if (key === 'items' || (key === 'additionalProperties' && typeof v === 'object'))
      result[key] = translatedInput(v, readJson, true);
  }
  return result;
}

function permission(value: Json): Fields {
  const result = { ...fields(value, 'permission') };
  if (result.scopeAlternatives)
    result.scopeAlternatives = Object.values(
      fields(result.scopeAlternatives, 'scopeAlternatives')
    ).map((v) => Object.keys(fields(v, 'scopes')));
  if (result.target && fields(result.target, 'target').parts) {
    result.target = {
      inputs: sortedFields(fields(result.target, 'target').parts!, 'parts').map(([, p]) => p.input!)
    };
  }
  return result;
}

export function manifestContract(resource: ManifestResource, readJson: (path: string) => unknown) {
  const { spec, metadata } = resource;
  const capabilities = Object.entries(spec.operations ?? {}).map(([id, row]) => {
    const cap: Fields = {
      id,
      ...row,
      permissions: Object.values(fields(row.permissions, 'permissions')).map(permission)
    };
    for (const key of ['input', 'output'])
      if (row[key] !== undefined) cap[key] = translatedInput(row[key], readJson);
    return cap;
  });
  const publicActions = ordered(spec.publicActions).map(
    ([id, { order: _order, implementations, metadata: rowMeta, ...other }]) => ({
      id,
      ...other,
      ...(rowMeta && fields(rowMeta, 'metadata').i18n
        ? { translations: fields(rowMeta, 'metadata').i18n }
        : {}),
      ...(implementations
        ? {
            implementations: sortedFields(implementations, 'implementations').map(([name]) => name)
          }
        : {})
    })
  );
  const capabilityGroups = ordered(spec.operationGroups).map(
    ([id, { title, description, operations, metadata: rowMeta }]) => {
      const i18n = rowMeta ? fields(rowMeta, 'metadata').i18n : undefined;
      return {
        id,
        title,
        ...(description !== undefined ? { summary: description } : {}),
        ...(i18n
          ? {
              translations: Object.fromEntries(
                Object.entries(fields(i18n, 'i18n')).map(([locale, value]) => {
                  const { title, description } = fields(value, 'i18n.' + locale);
                  return [locale, { title, summary: description }];
                })
              )
            }
          : {}),
        capabilities: sortedFields(operations!, 'operations').map(([name]) => name)
      };
    }
  );
  return {
    displayName: metadata.title ?? metadata.name,
    summary: metadata.description ?? metadata.title ?? metadata.name,
    ...(metadata.developer ? { developer: metadata.developer } : {}),
    ...(metadata.source ? { source: metadata.source } : {}),
    purpose: metadata.purpose ?? (resource.kind === 'Agent' ? 'agents' : 'other'),
    ...(metadata.section ? { section: metadata.section } : {}),
    ...(metadata.i18n ? { translations: metadata.i18n } : {}),
    ...(metadata.tags
      ? {
          tags: isLocaleTagLists(metadata.tags)
            ? metadata.tags
            : legacyManifestTags(metadata.tags).map((tag) => tag.labels)
        }
      : {}),
    identities: Object.entries(spec.identities ?? {}).map(([id, v]) => ({ id, ...v })),
    ...(spec.permissions
      ? {
          permissions: ordered(spec.permissions).map(([id, { order: _order, ...row }]) => ({
            id,
            ...row
          }))
        }
      : {}),
    ...(spec.connections
      ? {
          connections: Object.entries(spec.connections).map(([id, provider]) => ({
            ...provider,
            id
          }))
        }
      : {}),
    ...(spec.publicActions ? { publicActions } : {}),
    ...(spec.operationGroups ? { capabilityGroups } : {}),
    ...(spec.requires ? { requires: spec.requires } : {}),
    ...(spec.platforms ? { platforms: spec.platforms } : {}),
    capabilities
  };
}

export function manifestPatchRows(resource: ManifestResource) {
  if (Array.isArray(resource.spec.patches)) return resource.spec.patches;
  return ordered(resource.spec.patches).map(([, { order: _order, insert, ...other }]) => ({
    ...other,
    ...(insert
      ? {
          insert: sortedFields(insert, 'insert').map(([id, { order: _order, ...entry }]) => ({
            ...entry,
            id
          }))
        }
      : {})
  }));
}
