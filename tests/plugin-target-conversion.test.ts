import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  agentPluginToManifest,
  manifestToAgentPlugin,
  importManifestPackage,
  toBundlePackageSupply
} from '@keeco/imports';
import { parseManifest } from '@keeco/imports/manifest';
import { buildPluginTarget } from '@keeco/plugins/compatibility/dsh';

const text = (path: string, content: string) => ({ path, content: Buffer.from(content) });
const json = (path: string, value: unknown) => text(path, JSON.stringify(value));
const decode = (files: readonly { path: string; content: Uint8Array }[], path: string) =>
  Buffer.from(files.find((f) => f.path === path)!.content).toString();
const schema = 'https://agent-plugins.org/schemas/1.0.0/';

describe('standalone publication targets', () => {
  it('converts to a sibling directory and rejects an output inside the source', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'keeco-plugin-convert-'));
    try {
      const source = join(parent, 'source');
      await mkdir(source);
      await writeFile(
        join(source, 'plugin.json'),
        JSON.stringify({
          $schema: schema + 'plugin.schema.json',
          name: 'fixture',
          version: '1.0.0',
          description: 'Fixture'
        })
      );
      const script = fileURLToPath(new URL('../scripts/convert-plugin.mjs', import.meta.url));
      const convert = (out: string) =>
        promisify(execFile)(process.execPath, [script, '--to', 'keeco', source, out]);
      const output = join(parent, 'converted');
      await convert(output);
      expect(await readFile(join(output, 'keeco.yaml'), 'utf8')).toContain('fixture');
      await expect(convert(join(source, 'nested'))).rejects.toThrow('outside the source');
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  it('round-trips external identities, publication fields, member assets and empty directories without the original plugin.json', () => {
    const references = {
      root: [{ label: 'Repository', url: 'https://github.com/example/report' }],
      'mcp:Acme_API': [{ url: 'https://example.org/api' }]
    };
    const publication = {
      $schema: schema + 'plugin.schema.json',
      name: 'a-.b',
      version: '2.0.0',
      description: 'Report',
      keywords: ['tools'],
      author: { name: 'Example' },
      extensions: {
        'example.org': { data: [1, null, 'value'] },
        'cn.ac.tlaic.keeco': { references }
      }
    };
    const mcp = {
      $schema: schema + 'mcp.schema.json',
      mcpServers: { Acme_API: { type: 'stdio', command: './bin/run', cwd: './work' } }
    };
    const files = [
      json('plugin.json', publication),
      json('mcp.json', mcp),
      text('bin/run', 'test'),
      text('skills/研究/SKILL.md', '---\nname: 研究\ndescription: Research\n---\nBody\n'),
      { path: 'skills/研究/sample.bin', content: Buffer.from([0, 255]) }
    ];
    const authored = agentPluginToManifest({
      market: 'agent-plugins',
      files,
      directories: ['work']
    });
    expect(authored.files.map((f) => f.path)).not.toContain('plugin.json');
    const { resources, root } = parseManifest(decode(authored.files, 'keeco.yaml'));
    expect(resources.get(root)?.metadata.references).toEqual(references.root);
    expect([...resources.values()].find((r) => r.kind === 'Mcp')?.metadata.references).toEqual(
      references['mcp:Acme_API']
    );
    expect(
      [...resources.values()]
        .map((r) => r.spec.sourceName)
        .filter(Boolean)
        .sort()
    ).toEqual(['Acme_API', '研究']);
    const again = manifestToAgentPlugin(authored.files, authored.directories);
    expect(JSON.parse(decode(again.files, 'plugin.json'))).toEqual(publication);
    expect(again.directories).toContain('work');
    expect(again.files.map((f) => f.path).sort()).toEqual(files.map((f) => f.path).sort());
    for (const original of files.filter((f) => f.path !== 'plugin.json'))
      expect(Buffer.from(again.files.find((f) => f.path === original.path)!.content)).toEqual(
        original.content
      );
    expect(() => agentPluginToManifest({ market: 'agent-plugins', files })).toThrow(
      /missing|denied/i
    );
  });

  it('preserves root and member namespaces across Agent Plugins publication', () => {
    const yaml = [
      'apiVersion: keeco.dev/v1alpha1',
      'kind: Plugin',
      'metadata: { name: kit, namespace: team }',
      'spec:',
      '  agentPlugins: { name: kit }',
      '  contains: { skills: { brief: { namespace: shared }, legacy: { namespace: default } } }',
      '---',
      'apiVersion: keeco.dev/v1alpha1',
      'kind: Skill',
      'metadata: { name: brief, namespace: shared }',
      'spec: { path: skills/brief/SKILL.md }',
      '---',
      'apiVersion: keeco.dev/v1alpha1',
      'kind: Skill',
      'metadata: { name: legacy }',
      'spec: { path: skills/legacy/SKILL.md }'
    ].join('\n');
    const published = manifestToAgentPlugin([
      text('keeco.yaml', yaml),
      ...['brief', 'legacy'].map((name) =>
        text(
          'skills/' + name + '/SKILL.md',
          '---\nname: ' + name + '\ndescription: Research\n---\nBody\n'
        )
      )
    ]);
    const authored = agentPluginToManifest({ market: 'agent-plugins', ...published });
    const { root, owners } = parseManifest(decode(authored.files, 'keeco.yaml'));
    expect(root).toBe('Plugin/team/kit');
    expect(owners.get('Skill/shared/brief')).toBe(root);
    expect(owners.get('Skill/legacy')).toBe(root);
  });

  it('assigns each DSH registration to its actual entry across local imports', () => {
    const files = [
      json('package.json', {
        name: 'dsh-suite',
        version: '1.0.0',
        type: 'module',
        exports: { './one': './lib/one.js', './two': { import: './lib/two.js' } },
        dsh: { bundle: { patch: 'patch.yml' } }
      }),
      json('patch.yml', [
        {
          insert: [
            { id: 'one', name: 'dsh-suite/one' },
            { id: 'two', name: 'dsh-suite/two' }
          ]
        }
      ]),
      text('lib/one.js', "export { apply } from './shared.js'"),
      ...['shared', 'two'].map((part) =>
        text(
          'lib/' + part + '.js',
          `export function apply(ctx) {
        ctx.tools.register({name:'${part}',description:'Fixture',parameters:{type:'object',properties:{}},
          output:{schema:{type:'string'},render:(_,v)=>[{type:'text',text:v}]},execute:()=>'${part}'});
      }`
        )
      )
    ];
    const build = (source: typeof files) =>
      buildPluginTarget({ files: source, name: 'keeco-suite', version: '1.0.0', target: 'keeco' });
    const target = build(files);
    expect(target.findings).toEqual([]);
    const [row] = JSON.parse(decode(target.files, 'patch.yml'));
    expect(
      row.keeco.capabilities.map((cap: { id: string; entry: string }) => [cap.id, cap.entry])
    ).toEqual([
      ['shared', 'one'],
      ['two', 'two']
    ]);
    const ambiguous = files.map((f) =>
      f.path === 'lib/two.js' ? text(f.path, "export { apply } from './shared.js'") : f
    );
    expect(build(ambiguous)).toMatchObject({
      targetDigest: null,
      files: [],
      findings: [
        expect.objectContaining({ message: expect.stringContaining('owning Cordis entry') })
      ]
    });
  });

  it('compiles a native tool binding and refuses a mismatched registration before emitting DSH bytes', async () => {
    const base = 'examples/cordis/data-tools/';
    const files = await Promise.all(
      ['package.json', 'keeco.yaml', 'index.js'].map(async (path) => ({
        path,
        content: await readFile(base + path)
      }))
    );
    const compiled = importManifestPackage(files).supply;
    if (compiled.format !== 'bundle') throw Error('Expected a native Bundle');
    const bind = text(
      'index.js',
      `export const inject=['tools'];
      export function apply(ctx) {
        ctx.tools.bind('json.format',args => ({text:args.text}));
        ctx.tools.bind('json.keys',args => Object.keys(JSON.parse(args.text)));
      }`
    );
    const target = buildPluginTarget({
      files: compiled.files.map((f) => (f.path === bind.path ? bind : f)),
      name: '@test/dsh-bound',
      version: '1.0.1',
      target: 'dsh'
    });
    expect(target.findings).toEqual([]);
    expect(decode(target.files, 'index.js')).toContain('tools.register');
    const handlers = new Map<string, (args: { text: string }) => unknown>();
    const executable = await import(
      'data:text/javascript;base64,' +
        Buffer.from(decode(target.files, 'index.js')).toString('base64')
    );
    executable.apply({
      tools: {
        register(tool: { name: string; execute: (args: { text: string }) => unknown }) {
          handlers.set(tool.name, tool.execute);
        }
      }
    });
    expect(await handlers.get('json.keys')!({ text: '{"hello":1}' })).toEqual(['hello']);
    expect(target.files.some((f) => f.path === 'keeco.yaml')).toBe(false);
    const back = buildPluginTarget({
      files: target.files,
      name: '@test/keeco-bound',
      version: '1.0.1',
      target: 'keeco'
    });
    expect(back.findings).toEqual([]);
    expect(toBundlePackageSupply(back.files).components[0]?.descriptor.declaration).toEqual(
      compiled.components.find((c) => c.kind === 'bundle-host')?.descriptor.declaration
    );
    const altered = target.files.map((f) =>
      f.path === bind.path
        ? text(f.path, decode(target.files, f.path).replace('json.keys', 'other'))
        : f
    );
    expect(
      buildPluginTarget({
        files: altered,
        name: '@test/mismatch',
        version: '1.0.1',
        target: 'keeco'
      })
    ).toMatchObject({
      files: [],
      targetDigest: null,
      findings: [expect.objectContaining({ code: 'tool-contract-needs-port' })]
    });
  });
});
