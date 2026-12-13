// Run with a local checkout of the OmniRoute revision pinned in the vendor manifest.
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import prettier from 'prettier';
import { parseDocument } from 'yaml';

const repo = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(
  await readFile(resolve(repo, 'packages/model-adapters/upstream/omniroute.json'), 'utf8')
);
assert.ok(process.argv[2], 'Provide the local OmniRoute checkout path');
const upstream = resolve(process.argv[2]);
const git = (...args) =>
  execFileSync('git', ['-C', upstream, ...args], { encoding: 'utf8' }).trim();
assert.equal(git('rev-parse', 'HEAD'), manifest.commit);
assert.equal(git('status', '--porcelain', '--untracked-files=no'), '');

const sources = [
  'glm/cn',
  'bigmodel',
  'deepseek',
  'alibaba/cn',
  'volcengine/coding-plan',
  'openai',
  'anthropic',
  'gemini',
  'moonshot',
  'minimax/cn',
  'minimax',
  'stepfun',
  'qianfan',
  'tencent',
  'baichuan',
  'siliconflow',
  'mistral',
  'groq',
  'codestral',
  'xai',
  'nvidia',
  'cerebras',
  'together',
  'novita'
];
const imports = sources.map(
  (entry, index) => `import * as entry${index} from './providers/registry/${entry}/index.ts';`
);
const built = await build({
  stdin: {
    contents: [
      ...imports,
      "export { MODEL_SPECS } from '../../src/shared/constants/modelSpecs.ts';",
      `export const entries = [${sources.map((_, index) => `Object.values(entry${index}).find(value => value?.authType === 'apikey')`).join(',')}];`
    ].join('\n'),
    resolveDir: resolve(upstream, 'open-sse/config')
  },
  tsconfig: resolve(upstream, 'tsconfig.json'),
  nodePaths: [resolve(repo, 'node_modules')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false
});
const { entries, MODEL_SPECS } = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`
);
const declarations = {};
for (const [index, provider] of entries.entries()) {
  assert.ok(provider?.models, sources[index]);
  const models = {};
  for (const model of provider.models) {
    const spec = Object.hasOwn(MODEL_SPECS, model.id) ? MODEL_SPECS[model.id] : {};
    const declaration = {
      vision: model.supportsVision ?? spec.supportsVision,
      audio: model.supportsAudio ?? spec.supportsAudio,
      video: model.supportsVideo ?? spec.supportsVideo,
      tools: model.toolCalling ?? spec.supportsTools,
      reasoning: model.supportsReasoning ?? spec.supportsThinking,
      contextLength: model.contextLength ?? spec.contextWindow
    };
    if (Object.values(declaration).some((value) => value !== undefined))
      models[model.id] = declaration;
  }
  declarations[provider.id] = models;
}
// Known models belong to the setup route of the Model manifest that declares the preset.
const directory = resolve(repo, 'packages/plugins/src/modules/model-services');
const written = new Set();
for (const name of await readdir(directory)) {
  const path = resolve(directory, name, 'keeco.yaml');
  const doc = parseDocument(await readFile(path, 'utf8'));
  for (const service of doc.getIn(['spec', 'services']).items)
    for (const route of service.value.get('routes').items) {
      const setup = route.value.get('setup');
      const models = declarations[route.key.value];
      if (!setup || !models) continue;
      written.add(route.key.value);
      setup.flow = false;
      if (!Object.keys(models).length) {
        setup.delete('models');
        continue;
      }
      const node = doc.createNode(Object.entries(models).map(([id, model]) => ({ id, ...model })));
      for (const item of node.items) item.flow = true;
      setup.set('models', node);
    }
  await writeFile(
    path,
    await prettier.format(doc.toString({ lineWidth: 0 }), {
      ...(await prettier.resolveConfig(path)),
      filepath: path
    })
  );
}
assert.deepEqual(
  Object.keys(declarations).filter((id) => !written.has(id)),
  [],
  'Every OmniRoute preset belongs to a Model manifest setup route'
);
