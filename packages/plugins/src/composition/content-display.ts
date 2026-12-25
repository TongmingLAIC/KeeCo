import { readFileSync } from 'node:fs';
import { localizedAsset, localizedAssetTags, parseResourceIcon } from '@keeco/contracts';
import { parseManifest } from '@keeco/imports/manifest';
import { manifestResourceDisplay } from '@keeco/imports/manifest-assembly';
import { bundledContent } from './profiles/contributions.js';

// These npm workspaces also publish Agent Plugins content. Their Cordis execution stays host-owned.
const keys = new Set<string>();
export const bundledContentDisplay = new Map(
  bundledContent.map((name) => {
    const key = name.slice(name.lastIndexOf('/') + 1);
    if (keys.has(key)) throw Error('Duplicate bundled content key: ' + key);
    keys.add(key);
    const manifestUrl = new URL(import.meta.resolve(name + '/keeco.yaml'));
    const { root, resources } = parseManifest(readFileSync(manifestUrl, 'utf8'));
    if (root !== 'Plugin/' + key) throw Error('Unexpected bundled manifest root: ' + root);
    const resource = resources.get(root)!;
    const display = manifestResourceDisplay(resource.metadata);
    const ref = parseResourceIcon(display.icon);
    const icon =
      ref &&
      ('src' in ref
        ? ref.src
        : 'data:' +
          ref.mediaType +
          ';base64,' +
          readFileSync(new URL(ref.path, manifestUrl)).toString('base64'));
    const source = localizedAsset(display, 'zh-CN');
    const english = localizedAsset(display, 'en');
    const translations = { ...display.i18n?.translations };
    translations['zh-CN'] = {
      name: source.name,
      description: source.description,
      ...translations['zh-CN']
    };
    for (const [locale, fields] of Object.entries(translations)) {
      // The builtin product API also exposes summary and positional sceneTags to existing clients.
      const messages = { ...fields };
      if (fields.description) messages.summary = fields.description;
      for (const [field, value] of Object.entries(fields))
        if (/^tags\.\d+$/.test(field)) messages['sceneTags.' + field.slice(5)] = value;
      translations[locale] = messages;
    }
    return [
      key,
      {
        name: source.name,
        at: resource.spec.at === true,
        ...(display.references ? { references: display.references } : {}),
        ...(icon ? { icon } : {}),
        summary: source.description,
        tags: localizedAssetTags(display, 'zh-CN').map((tag) => tag.label),
        english: [english.name, english.description] as const,
        i18n: { defaultLocale: 'zh-CN', translations }
      }
    ];
  })
);
