// Run with a local checkout of the OmniRoute revision pinned in the vendor manifest.
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import prettier from 'prettier';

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

// KeeCo chooses the visible services, labels and fallback candidates. The registry
// supplies the actual endpoint, wire format and candidate-model membership.
const choices = [
  ['glm/cn', '智谱 Coding Plan（中国）', 'glm-5.3-flash'],
  ['bigmodel', '智谱标准 API（中国）', 'glm-5.3-flash'],
  ['deepseek', 'DeepSeek', 'deepseek-v4-flash'],
  ['alibaba/cn', '阿里云百炼（中国）', 'qwen3.7-plus'],
  ['volcengine/coding-plan', '火山方舟 Coding Plan', 'glm-5.2'],
  ['openai', 'OpenAI', 'gpt-4.1-mini'],
  ['anthropic', 'Anthropic', 'claude-haiku-5-5'],
  ['gemini', 'Google Gemini', 'gemini-2.5-flash'],
  ['moonshot', 'Moonshot AI · Kimi', 'kimi-k2.6'],
  ['minimax/cn', 'MiniMax（中国）', 'MiniMax-M3'],
  ['minimax', 'MiniMax（国际）', 'MiniMax-M3'],
  ['stepfun', '阶跃星辰 StepFun', 'step-5-preview'],
  ['qianfan', '百度千帆', 'ernie-5.1'],
  ['tencent', '腾讯混元', 'hunyuan-turbos-latest'],
  ['baichuan', '百川智能', 'Baichuan4-Turbo'],
  ['siliconflow', '硅基流动 SiliconFlow', 'deepseek-ai/DeepSeek-V3.2'],
  ['mistral', 'Mistral AI', 'mistral-small-latest'],
  ['groq', 'Groq', 'openai/gpt-oss-20b'],
  ['codestral', 'Mistral Codestral', 'codestral-latest'],
  ['xai', 'xAI', 'grok-4.3'],
  ['nvidia', 'NVIDIA NIM', 'google/gemma-4-31b-it'],
  ['cerebras', 'Cerebras', 'gpt-oss-120b'],
  ['together', 'Together AI', 'meta-llama/Llama-3.3-70B-Instruct-Turbo'],
  ['novita', 'Novita AI', 'deepseek/deepseek-v4-flash']
];
const imports = choices.map(
  ([entry], index) => `import * as entry${index} from './providers/registry/${entry}/index.ts';`
);
const built = await build({
  stdin: {
    contents: [
      ...imports,
      "export { MODEL_SPECS } from '../../src/shared/constants/modelSpecs.ts';",
      "export { GLM_ANTHROPIC_DEFAULT_BASE_URLS } from './glmProvider.ts';",
      `export const entries = [${choices.map((_, index) => `Object.values(entry${index}).find(value => value?.authType === 'apikey')`).join(',')}];`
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
const { entries, MODEL_SPECS, GLM_ANTHROPIC_DEFAULT_BASE_URLS } = await import(
  `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].contents).toString('base64')}`
);
const formats = {
  openai: ['openai.chat', '/chat/completions'],
  claude: ['anthropic.messages', '/messages'],
  gemini: ['gemini.generate_content', '/models']
};
const providers = entries.map((entry, index) => {
  const [, label, suggestedModel] = choices[index];
  assert.ok(
    entry?.models.some((model) => model.id === suggestedModel),
    label
  );
  if (entry.format === 'openai') assert.equal(entry.authHeader, 'bearer', label);
  const glm = entry.id === 'glm-cn';
  const endpoint = glm ? GLM_ANTHROPIC_DEFAULT_BASE_URLS.china : entry.baseUrl;
  const [protocol, suffix] = formats[glm ? 'claude' : entry.format];
  assert.ok(endpoint.startsWith('https://') && endpoint.endsWith(suffix), label);
  return {
    id: entry.id,
    label,
    baseUrl: endpoint.slice(0, -suffix.length),
    protocol,
    suggestedModel
  };
});
// KeeCo-owned regional variants: the pinned registry models only the international
// endpoint for some vendors, but each vendor runs a separate China platform with
// independent accounts, balances and API keys (a key from one platform is rejected
// with 401 by the other). Wire format and model ids are identical, so project an
// extra picker entry instead of making users hand-edit the address.
const regionalVariants = [
  {
    sourceId: 'moonshot',
    id: 'moonshot-cn',
    label: 'Moonshot AI · Kimi（中国）',
    baseUrl: 'https://api.moonshot.cn/v1'
  }
];
const catalog = [];
for (const provider of providers) {
  catalog.push(provider);
  for (const variant of regionalVariants) {
    if (variant.sourceId !== provider.id) continue;
    assert.equal(provider.protocol, 'openai.chat', variant.label);
    assert.ok(
      variant.baseUrl.startsWith('https://') && variant.baseUrl.endsWith('/v1'),
      variant.label
    );
    catalog.push({
      id: variant.id,
      label: variant.label,
      baseUrl: variant.baseUrl,
      protocol: provider.protocol,
      suggestedModel: provider.suggestedModel
    });
  }
}
for (const variant of regionalVariants) {
  assert.ok(
    catalog.some((provider) => provider.id === variant.id),
    variant.label
  );
}
const target = resolve(repo, 'packages/contracts/src/omniroute/setup-providers.ts');
const contents = `// Generated by scripts/generate-omniroute-setup-providers.mjs from OmniRoute ${manifest.version}.
import type { LanguageProtocol } from '@keeco/contracts/language-protocol';

export interface SetupProvider {
  id: string;
  label: string;
  baseUrl: string;
  protocol: LanguageProtocol;
  suggestedModel: string;
}

// Suggested models must pass the real gateway check before becoming the default.
export const setupProviders: readonly SetupProvider[] = ${JSON.stringify(catalog)};
`;
await writeFile(
  target,
  await prettier.format(contents, { ...(await prettier.resolveConfig(target)), filepath: target })
);

// Keep model capabilities separate from the small provider picker. Read only
// exact catalog IDs and declared fields; do not infer from model names or families.
const declarations = {};
for (const provider of entries) {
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
// Regional variants serve exactly the models of their source entry.
for (const variant of regionalVariants) {
  const source = declarations[variant.sourceId];
  if (source) declarations[variant.id] = source;
}
const capabilitiesTarget = resolve(repo, 'packages/contracts/src/omniroute/model-declarations.ts');
const capabilities = `// Generated by scripts/generate-omniroute-setup-providers.mjs from OmniRoute ${manifest.version}.
export interface OmniRouteModelDeclaration {
  vision?: boolean;
  audio?: boolean;
  video?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  contextLength?: number;
}
const declarations: Readonly<Record<string, Readonly<Record<string, OmniRouteModelDeclaration>>>> = ${JSON.stringify(declarations)};
export function omniRouteModelDeclaration(provider: string, model: string): OmniRouteModelDeclaration | undefined {
  if (!Object.hasOwn(declarations, provider)) return undefined;
  const entries = declarations[provider]!;
  return Object.hasOwn(entries, model) ? entries[model] : undefined;
}
`;
await writeFile(
  capabilitiesTarget,
  await prettier.format(capabilities, {
    ...(await prettier.resolveConfig(capabilitiesTarget)),
    filepath: capabilitiesTarget
  })
);
