import { strToU8, zipSync } from 'fflate';
import { parseDocument, stringify as stringifyYaml } from 'yaml';

/** A KeeCo package as the files of one directory, by package-relative path. */
export type PackageFiles = Record<string, string>;

/** Resource names in a manifest are DNS subdomains. */
const resourceName =
  /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$/;
/** A SKILL.md name is letters and digits joined by single hyphens. */
const skillName = /^[\p{Ll}\p{Lo}\p{Nd}]+(?:-[\p{Ll}\p{Lo}\p{Nd}]+)*$/u;

/** What a revision of a work is called in its package: the revision is the release. */
const release = (revision: number) => `${Math.max(1, Math.floor(revision) || 1)}.0.0`;

/** A short stable name for a title that brings no key of its own. Not a security digest. */
function titleTag(title: string) {
  let hash = 0x811c9dc5;
  for (const character of title) {
    hash ^= character.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** The name SKILL.md carries: the title's letters and digits in lower case, or "skill" when it has none. */
export function skillEntryName(title: string) {
  const name = title
    .toLowerCase()
    // Anything that is not a lower-case or other letter or a digit separates words.
    .replace(/(?:(?![\p{Ll}\p{Lo}\p{Nd}])[\s\S])+/gu, '-')
    .replace(/^-+|-+$/g, '');
  const shortened = name.slice(0, 64).replace(/-+$/, '');
  return shortened && skillName.test(shortened) ? shortened : 'skill';
}

export interface SkillPackageInput {
  /** The skill's key, which names the resource. Absent for a skill not saved yet. */
  key?: string | undefined;
  title: string;
  description?: string | undefined;
  /** The skill's entry text: what SKILL.md says after its frontmatter. */
  instruction: string;
  revision: number;
}

/** A skill as the package KeeCo installs: a `keeco.yaml` Skill document and the SKILL.md it points at. */
export function skillPackageFiles(skill: SkillPackageInput, assets?: PackageFiles): PackageFiles {
  const entry = assets?.['SKILL.md'];
  if (assets && entry === undefined) throw Error('技能修订的附件缺少 SKILL.md');
  const header = entry?.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
  const metadata = header === undefined ? undefined : parseDocument(header);
  const sourceName = metadata?.errors.length === 0 ? metadata.get('name') : undefined;
  const hasSourceName =
    typeof sourceName === 'string' && [...sourceName].length <= 64 && skillName.test(sourceName);
  const entryName = hasSourceName ? sourceName : skillEntryName(skill.title);
  const directory = assets && Object.hasOwn(assets, 'keeco.yaml') ? 'skill/' : '';
  const path = directory + 'SKILL.md';
  const name =
    skill.key && resourceName.test(skill.key) && skill.key.length <= 253
      ? skill.key
      : `skill-${titleTag(skill.title)}`;
  // SKILL.md must name itself; a frontmatter description is read as one line of at most 1024 characters.
  const description = (skill.description?.trim() || skill.title).slice(0, 1024);
  const version = release(skill.revision);
  return {
    ...Object.fromEntries(
      Object.entries(assets ?? {}).map(([file, content]) => [directory + file, content])
    ),
    'keeco.yaml': stringifyYaml(
      {
        apiVersion: 'keeco.dev/v1alpha1',
        kind: 'Skill',
        metadata: { name, title: skill.title, description, version },
        spec: { path, ...(entryName !== name ? { sourceName: entryName } : {}) }
      },
      { lineWidth: 0 }
    ),
    [path]: hasSourceName
      ? entry!
      : `---\n${stringifyYaml({ name: entryName, description, version }, { lineWidth: 0 })}---\n${entry ?? skill.instruction.trim() + '\n'}`
  };
}

export interface AgentPackageInput {
  id: string;
  title: string;
  description?: string | undefined;
  /** The agent's stored definition, written unchanged for `keeco.yaml` to point at. */
  definition: unknown;
  version: number;
}

/** An agent as the package KeeCo reads: a `keeco.yaml` Agent document and the definition file it points at. */
export function agentPackageFiles(agent: AgentPackageInput): PackageFiles {
  const name = `agent-${agent.id.toLowerCase()}`;
  return {
    'keeco.yaml': stringifyYaml(
      {
        apiVersion: 'keeco.dev/v1alpha1',
        kind: 'Agent',
        metadata: {
          name,
          title: agent.title,
          ...(agent.description?.trim() ? { description: agent.description.trim() } : {}),
          version: release(agent.version)
        },
        spec: { path: 'agent.json' }
      },
      { lineWidth: 0 }
    ),
    'agent.json': `${JSON.stringify(agent.definition, null, 2)}\n`
  };
}

export interface PluginPackageInput {
  /** The name package.json gives the package. The manifest's one entry loads it. */
  packageName: string;
  title: string;
  description?: string | undefined;
}

/** The resource name in a manifest is a DNS name, so an npm scope is left out. */
export function pluginResourceName(packageName: string) {
  const unscoped = packageName.replace(/^@[^/]+\//, '');
  return resourceName.test(unscoped) && unscoped.length <= 253
    ? unscoped
    : `plugin-${titleTag(packageName)}`;
}

/** The Cordis entry that loads the package itself. */
const pluginEntry = (packageName: string) => `keeco-${pluginResourceName(packageName)}`;

function pluginManifest(plugin: PluginPackageInput, operations?: Record<string, unknown>) {
  const entry = pluginEntry(plugin.packageName);
  return {
    apiVersion: 'keeco.dev/v1alpha1',
    kind: 'Plugin',
    metadata: {
      name: pluginResourceName(plugin.packageName),
      version: '0.1.0',
      title: plugin.title,
      ...(plugin.description?.trim() ? { description: plugin.description.trim() } : {})
    },
    spec: {
      patches: { insert: [{ id: entry, name: plugin.packageName }] },
      ...(operations ? { operations } : {})
    }
  };
}

/** A first manifest for a code directory that has none: it loads the package and declares nothing yet. */
export const pluginManifestFile = (plugin: PluginPackageInput) =>
  stringifyYaml(pluginManifest(plugin), { lineWidth: 0 });

/**
 * A plugin that installs as it is: a `keeco.yaml` Plugin document that declares one tool, the package
 * the document's entry loads, and a Cordis plugin that provides the declared tool.
 */
export function pluginStarterFiles(plugin: PluginPackageInput): PackageFiles {
  const entry = pluginEntry(plugin.packageName);
  return {
    'keeco.yaml': stringifyYaml(
      pluginManifest(plugin, {
        hello: {
          kind: 'tool',
          entry,
          version: '1.0.0',
          title: '打招呼',
          description: '回复一句问候。',
          effect: 'none',
          input: {
            type: 'object',
            properties: { name: { type: 'string' } },
            requiredFields: ['name'],
            additionalProperties: false
          },
          output: {
            type: 'object',
            properties: { text: { type: 'string' } },
            requiredFields: ['text'],
            additionalProperties: false
          }
        }
      }),
      { lineWidth: 0 }
    ),
    'package.json': `${JSON.stringify(
      { name: plugin.packageName, version: '0.1.0', type: 'module', main: 'index.js' },
      null,
      2
    )}\n`,
    'index.js': `/** A standalone Cordis plugin. Replace the tool with your own, then save this directory from the creator center. */
export default {
  name: ${JSON.stringify(entry)},
  inject: ['tools'],
  apply(ctx) {
    ctx.tools.register({
      name: 'hello',
      description: 'Reply with a greeting.',
      sideEffect: 'none',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string' } },
        required: ['name'],
        additionalProperties: false
      },
      output: {
        schema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false
        },
        render: (_args, value) => [{ type: 'text', text: value.text }]
      },
      async execute(args) {
        return { text: \`你好，\${args.name}。\` };
      }
    });
  }
};
`
  };
}

/** Saves a package as one zip named after the work. */
export function downloadPackage(filename: string, files: PackageFiles) {
  const zipped = zipSync(
    Object.fromEntries(Object.entries(files).map(([path, content]) => [path, strToU8(content)]))
  );
  const url = URL.createObjectURL(new Blob([new Uint8Array(zipped)], { type: 'application/zip' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${filename.replace(/[\\/:*?"<>|]/g, '-')}.zip`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
