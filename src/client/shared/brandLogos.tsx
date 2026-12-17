import * as logos from './assets/logos';

export type BrandLogoCategory = 'communication' | 'codingAgent' | 'llm';

export interface BrandLogoRecord {
  key: string;
  category: BrandLogoCategory;
  name: string;
  src: string;
  sourceUrl: string;
  aliases: readonly string[];
  tone: string;
}

const lobeIconSource = 'https://unpkg.com/@lobehub/icons-static-svg@1.91.0/icons/';

const iconifySource = 'https://api.iconify.design/';

export const communicationLogoRecords: Record<string, BrandLogoRecord> = {
  'tencent-meeting': {
    key: 'tencent-meeting',
    category: 'communication',
    name: '腾讯会议',
    src: logos.tencentMeetingLogoUrl,
    sourceUrl: 'https://cdn.meeting.tencent.com/assets/next-website/logo128.png',
    aliases: ['tencent-meeting', 'tencent meeting', 'wemeet', '腾讯会议'],
    tone: '#0086ff'
  },
  wecom: {
    key: 'wecom',
    category: 'communication',
    name: '企业微信',
    src: logos.wecomLogoUrl,
    sourceUrl:
      'https://wwcdn.weixin.qq.com/node/wwnl/wwnl/style/images/officialImages$h053b269.svg',
    aliases: ['wecom', 'weixin work', 'wechat work', 'wxwork', '企业微信', '企微'],
    tone: '#0082f0'
  },
  feishu: {
    key: 'feishu',
    category: 'communication',
    name: '飞书',
    src: logos.feishuLogoUrl,
    sourceUrl:
      'https://raw.githubusercontent.com/flathub/cn.feishu.Feishu/master/cn.feishu.Feishu.svg',
    aliases: ['feishu', 'lark', '飞书', 'larksuite'],
    tone: '#3370ff'
  },
  dingtalk: {
    key: 'dingtalk',
    category: 'communication',
    name: '钉钉',
    src: logos.dingtalkLogoUrl,
    sourceUrl:
      'https://img.alicdn.com/imgextra/i3/O1CN01WMvMRG1ks3Ixc9x1v_!!6000000004738-55-tps-32-32.svg',
    aliases: ['dingtalk', 'dingding', '钉钉'],
    tone: '#007fff'
  },
  wechat: {
    key: 'wechat',
    category: 'communication',
    name: '微信',
    src: logos.wechatLogoUrl,
    sourceUrl: `${iconifySource}tdesign:logo-wechat.svg`,
    aliases: ['wechat', 'weixin', '微信'],
    tone: '#07c160'
  },
  slack: {
    key: 'slack',
    category: 'communication',
    name: 'Slack',
    src: logos.slackLogoUrl,
    sourceUrl: `${iconifySource}logos:slack-icon.svg`,
    aliases: ['slack'],
    tone: '#4a154b'
  },
  microsoftTeams: {
    key: 'microsoftTeams',
    category: 'communication',
    name: 'Microsoft Teams',
    src: logos.microsoftTeamsLogoUrl,
    sourceUrl: `${iconifySource}logos:microsoft-teams.svg`,
    aliases: ['microsoft teams', 'teams', 'ms teams'],
    tone: '#6264a7'
  },
  zoom: {
    key: 'zoom',
    category: 'communication',
    name: 'Zoom',
    src: logos.zoomLogoUrl,
    sourceUrl: `${iconifySource}logos:zoom-icon.svg`,
    aliases: ['zoom', 'zoom meeting'],
    tone: '#0b5cff'
  },
  googleMeet: {
    key: 'googleMeet',
    category: 'communication',
    name: 'Google Meet',
    src: logos.googleMeetLogoUrl,
    sourceUrl: `${iconifySource}logos:google-meet.svg`,
    aliases: ['google meet', 'meet'],
    tone: '#00897b'
  },
  discord: {
    key: 'discord',
    category: 'communication',
    name: 'Discord',
    src: logos.discordLogoUrl,
    sourceUrl: `${iconifySource}logos:discord-icon.svg`,
    aliases: ['discord'],
    tone: '#5865f2'
  },
  telegram: {
    key: 'telegram',
    category: 'communication',
    name: 'Telegram',
    src: logos.telegramLogoUrl,
    sourceUrl: `${iconifySource}logos:telegram.svg`,
    aliases: ['telegram'],
    tone: '#229ed9'
  }
};

export const llmProviderLogoRecords: Record<string, BrandLogoRecord> = {
  openai: {
    key: 'openai',
    category: 'llm',
    name: 'OpenAI',
    src: logos.openaiLogoUrl,
    sourceUrl: `${lobeIconSource}openai.svg`,
    aliases: [
      'openai',
      'chatgpt',
      'gpt',
      'gpt-3.5',
      'gpt-4',
      'gpt-4o',
      'gpt-4.1',
      'gpt-5',
      'o1',
      'o3',
      'o4-mini'
    ],
    tone: '#111827'
  },
  anthropic: {
    key: 'anthropic',
    category: 'llm',
    name: 'Anthropic',
    src: logos.anthropicLogoUrl,
    sourceUrl: `${lobeIconSource}anthropic.svg`,
    aliases: ['anthropic', 'anthropic claude'],
    tone: '#d97757'
  },
  claude: {
    key: 'claude',
    category: 'llm',
    name: 'Claude',
    src: logos.claudeLogoUrl,
    sourceUrl: `${lobeIconSource}claude-color.svg`,
    aliases: [
      'claude',
      'claude sonnet',
      'claude opus',
      'claude haiku',
      'claude-3',
      'claude-3.5',
      'claude-3.7',
      'claude-4'
    ],
    tone: '#d97757'
  },
  gemini: {
    key: 'gemini',
    category: 'llm',
    name: 'Gemini',
    src: logos.geminiLogoUrl,
    sourceUrl: `${lobeIconSource}gemini-color.svg`,
    aliases: ['gemini', 'google gemini', 'bard', 'gemini pro', 'gemini flash'],
    tone: '#4285f4'
  },
  deepseek: {
    key: 'deepseek',
    category: 'llm',
    name: 'DeepSeek',
    src: logos.deepseekLogoUrl,
    sourceUrl: `${lobeIconSource}deepseek-color.svg`,
    aliases: [
      'deepseek',
      'deep seek',
      '深度求索',
      'deepseek ai',
      'deepseek-chat',
      'deepseek-reasoner'
    ],
    tone: '#4d6bfe'
  },
  qwen: {
    key: 'qwen',
    category: 'llm',
    name: '通义千问',
    src: logos.qwenLogoUrl,
    sourceUrl: `${lobeIconSource}qwen-color.svg`,
    aliases: [
      'qwen',
      'qwen2',
      'qwen2.5',
      'qwen3',
      'qwq',
      '通义千问',
      '通义',
      'tongyi',
      'dashscope',
      '通义灵码'
    ],
    tone: '#615ced'
  },
  kimi: {
    key: 'kimi',
    category: 'llm',
    name: 'Kimi',
    src: logos.kimiLogoUrl,
    sourceUrl: `${lobeIconSource}kimi-color.svg`,
    aliases: ['kimi', 'kimi k1', 'kimi k2', 'kimi-k', 'moonshot kimi'],
    tone: '#111827'
  },
  moonshot: {
    key: 'moonshot',
    category: 'llm',
    name: 'Moonshot AI',
    src: logos.moonshotLogoUrl,
    sourceUrl: `${lobeIconSource}moonshot.svg`,
    aliases: ['moonshot', 'moonshot ai', '月之暗面'],
    tone: '#111827'
  },
  zhipu: {
    key: 'zhipu',
    category: 'llm',
    name: '智谱 AI',
    src: logos.zhipuLogoUrl,
    sourceUrl: `${lobeIconSource}zhipu-color.svg`,
    aliases: [
      'zhipu',
      'zhipu ai',
      '智谱',
      '智谱ai',
      '智谱开放平台',
      'glm-cn',
      'bigmodel',
      '智谱 Coding Plan（中国）',
      '智谱标准 API（中国）'
    ],
    tone: '#2454ff'
  },
  zai: {
    key: 'zai',
    category: 'llm',
    name: 'Z.ai',
    src: logos.zaiLogoUrl,
    sourceUrl: `${lobeIconSource}zai.svg`,
    aliases: ['z-ai', 'z.ai', 'zai', 'glm-5', 'glm'],
    tone: '#111827'
  },
  chatglm: {
    key: 'chatglm',
    category: 'llm',
    name: 'ChatGLM',
    src: logos.chatglmLogoUrl,
    sourceUrl: `${lobeIconSource}chatglm-color.svg`,
    aliases: ['chatglm', 'glm', 'glm-4', 'glm-5', 'glm-v'],
    tone: '#2468ff'
  },
  minimax: {
    key: 'minimax',
    category: 'llm',
    name: 'MiniMax',
    src: logos.minimaxLogoUrl,
    sourceUrl: `${lobeIconSource}minimax-color.svg`,
    aliases: ['minimax', 'mini max', 'abab', '海螺'],
    tone: '#111827'
  },
  doubao: {
    key: 'doubao',
    category: 'llm',
    name: '豆包',
    src: logos.doubaoLogoUrl,
    sourceUrl: `${lobeIconSource}doubao-color.svg`,
    aliases: ['doubao', 'doubao-seed', 'seed', '豆包'],
    tone: '#1e6fff'
  },
  volcengine: {
    key: 'volcengine',
    category: 'llm',
    name: '火山引擎',
    src: logos.volcengineLogoUrl,
    sourceUrl: `${lobeIconSource}volcengine-color.svg`,
    aliases: ['volcengine', 'volc engine', 'volces', '火山引擎', '火山方舟', 'ark'],
    tone: '#1664ff'
  },
  baidu: {
    key: 'baidu',
    category: 'llm',
    name: '百度',
    src: logos.baiduLogoUrl,
    sourceUrl: `${lobeIconSource}baidu-color.svg`,
    aliases: ['baidu', '百度', 'baidu ai cloud', '百度智能云', 'qianfan', '千帆'],
    tone: '#2932e1'
  },
  wenxin: {
    key: 'wenxin',
    category: 'llm',
    name: '文心一言',
    src: logos.wenxinLogoUrl,
    sourceUrl: `${lobeIconSource}wenxin-color.svg`,
    aliases: ['wenxin', 'ernie', '文心', '文心一言', '千帆'],
    tone: '#1d4ed8'
  },
  tencent: {
    key: 'tencent',
    category: 'llm',
    name: '腾讯',
    src: logos.tencentLogoUrl,
    sourceUrl: `${lobeIconSource}tencent-color.svg`,
    aliases: ['tencent', '腾讯', 'tencent cloud', '腾讯云'],
    tone: '#0052d9'
  },
  hunyuan: {
    key: 'hunyuan',
    category: 'llm',
    name: '腾讯混元',
    src: logos.hunyuanLogoUrl,
    sourceUrl: `${lobeIconSource}hunyuan-color.svg`,
    aliases: ['hunyuan', '腾讯混元', '混元'],
    tone: '#0052d9'
  },
  iflytek: {
    key: 'iflytek',
    category: 'llm',
    name: '讯飞开放平台',
    src: logos.iflytekLogoUrl,
    sourceUrl: `${lobeIconSource}iflytekcloud-color.svg`,
    aliases: ['iflytek', '科大讯飞', '讯飞开放平台', '讯飞'],
    tone: '#2563eb'
  },
  spark: {
    key: 'spark',
    category: 'llm',
    name: '讯飞星火',
    src: logos.sparkLogoUrl,
    sourceUrl: `${lobeIconSource}spark-color.svg`,
    aliases: ['spark', '讯飞星火', '星火', 'sparkdesk'],
    tone: '#f97316'
  },
  baichuan: {
    key: 'baichuan',
    category: 'llm',
    name: '百川智能',
    src: logos.baichuanLogoUrl,
    sourceUrl: `${lobeIconSource}baichuan-color.svg`,
    aliases: ['baichuan', '百川', '百川智能'],
    tone: '#111827'
  },
  zeroone: {
    key: 'zeroone',
    category: 'llm',
    name: '零一万物',
    src: logos.zerooneLogoUrl,
    sourceUrl: `${lobeIconSource}zeroone-color.svg`,
    aliases: ['01.ai', '01ai', 'zeroone', 'lingyiwanwu', '零一万物'],
    tone: '#111827'
  },
  yi: {
    key: 'yi',
    category: 'llm',
    name: 'Yi',
    src: logos.yiLogoUrl,
    sourceUrl: `${lobeIconSource}yi-color.svg`,
    aliases: ['yi', 'yi model', 'yi-large'],
    tone: '#111827'
  },
  stepfun: {
    key: 'stepfun',
    category: 'llm',
    name: '阶跃星辰',
    src: logos.stepfunLogoUrl,
    sourceUrl: `${lobeIconSource}stepfun-color.svg`,
    aliases: ['stepfun', 'step', '阶跃星辰', '阶跃'],
    tone: '#111827'
  },
  mistral: {
    key: 'mistral',
    category: 'llm',
    name: 'Mistral AI',
    src: logos.mistralLogoUrl,
    sourceUrl: `${lobeIconSource}mistral-color.svg`,
    aliases: ['mistral', 'mistral ai', 'mixtral'],
    tone: '#ff7000'
  },
  cohere: {
    key: 'cohere',
    category: 'llm',
    name: 'Cohere',
    src: logos.cohereLogoUrl,
    sourceUrl: `${lobeIconSource}cohere-color.svg`,
    aliases: ['cohere', 'command r'],
    tone: '#39594d'
  },
  ollama: {
    key: 'ollama',
    category: 'llm',
    name: 'Ollama',
    src: logos.ollamaLogoUrl,
    sourceUrl: `${lobeIconSource}ollama.svg`,
    aliases: ['ollama'],
    tone: '#111827'
  },
  openrouter: {
    key: 'openrouter',
    category: 'llm',
    name: 'OpenRouter',
    src: logos.openrouterLogoUrl,
    sourceUrl: `${lobeIconSource}openrouter.svg`,
    aliases: ['openrouter', 'open router'],
    tone: '#111827'
  },
  siliconflow: {
    key: 'siliconflow',
    category: 'llm',
    name: '硅基流动',
    src: logos.siliconflowLogoUrl,
    sourceUrl: `${lobeIconSource}siliconcloud-color.svg`,
    aliases: ['siliconflow', 'silicon flow', 'siliconcloud', '硅基流动', '硅基'],
    tone: '#111827'
  },
  huggingface: {
    key: 'huggingface',
    category: 'llm',
    name: 'Hugging Face',
    src: logos.huggingFaceLogoUrl,
    sourceUrl: `${lobeIconSource}huggingface-color.svg`,
    aliases: ['huggingface', 'hugging face', 'hf'],
    tone: '#ffcc4d'
  },
  xai: {
    key: 'xai',
    category: 'llm',
    name: 'xAI',
    src: logos.xaiLogoUrl,
    sourceUrl: `${lobeIconSource}xai.svg`,
    aliases: ['xai', 'x.ai'],
    tone: '#111827'
  },
  grok: {
    key: 'grok',
    category: 'llm',
    name: 'Grok',
    src: logos.grokLogoUrl,
    sourceUrl: `${lobeIconSource}grok.svg`,
    aliases: ['grok'],
    tone: '#111827'
  },
  meta: {
    key: 'meta',
    category: 'llm',
    name: 'Meta',
    src: logos.metaLogoUrl,
    sourceUrl: `${lobeIconSource}meta-color.svg`,
    aliases: ['meta', 'llama', 'meta ai'],
    tone: '#0467df'
  },
  perplexity: {
    key: 'perplexity',
    category: 'llm',
    name: 'Perplexity',
    src: logos.perplexityLogoUrl,
    sourceUrl: `${lobeIconSource}perplexity-color.svg`,
    aliases: ['perplexity', 'pplx'],
    tone: '#1fb8cd'
  },
  groq: {
    key: 'groq',
    category: 'llm',
    name: 'Groq',
    src: logos.groqLogoUrl,
    sourceUrl: `${lobeIconSource}groq.svg`,
    aliases: ['groq'],
    tone: '#f55036'
  },
  together: {
    key: 'together',
    category: 'llm',
    name: 'Together AI',
    src: logos.togetherLogoUrl,
    sourceUrl: `${lobeIconSource}together-color.svg`,
    aliases: ['together', 'together ai'],
    tone: '#111827'
  },
  replicate: {
    key: 'replicate',
    category: 'llm',
    name: 'Replicate',
    src: logos.replicateLogoUrl,
    sourceUrl: `${lobeIconSource}replicate.svg`,
    aliases: ['replicate'],
    tone: '#111827'
  },
  nvidia: {
    key: 'nvidia',
    category: 'llm',
    name: 'NVIDIA',
    src: logos.nvidiaLogoUrl,
    sourceUrl: `${lobeIconSource}nvidia-color.svg`,
    aliases: ['nvidia', 'nim', 'nvidia ai'],
    tone: '#76b900'
  },
  azureai: {
    key: 'azureai',
    category: 'llm',
    name: 'Azure AI',
    src: logos.azureAiLogoUrl,
    sourceUrl: `${lobeIconSource}azureai-color.svg`,
    aliases: ['azure ai', 'azureai', 'azure openai', 'microsoft azure ai'],
    tone: '#0078d4'
  },
  bedrock: {
    key: 'bedrock',
    category: 'llm',
    name: 'Amazon Bedrock',
    src: logos.bedrockLogoUrl,
    sourceUrl: `${lobeIconSource}bedrock-color.svg`,
    aliases: ['bedrock', 'amazon bedrock'],
    tone: '#ff9900'
  },
  aws: {
    key: 'aws',
    category: 'llm',
    name: 'AWS',
    src: logos.awsLogoUrl,
    sourceUrl: `${lobeIconSource}aws-color.svg`,
    aliases: ['aws', 'amazon web services'],
    tone: '#ff9900'
  },
  modelscope: {
    key: 'modelscope',
    category: 'llm',
    name: '魔搭 ModelScope',
    src: logos.modelscopeLogoUrl,
    sourceUrl: `${lobeIconSource}modelscope-color.svg`,
    aliases: ['modelscope', 'model scope', '魔搭'],
    tone: '#615ced'
  },
  bailian: {
    key: 'bailian',
    category: 'llm',
    name: '阿里云百炼',
    src: logos.bailianLogoUrl,
    sourceUrl: `${lobeIconSource}bailian-color.svg`,
    aliases: ['bailian', '阿里云百炼', '百炼'],
    tone: '#615ced'
  },
  stability: {
    key: 'stability',
    category: 'llm',
    name: 'Stability AI',
    src: logos.stabilityLogoUrl,
    sourceUrl: `${lobeIconSource}stability-color.svg`,
    aliases: ['stability', 'stability ai', 'stable diffusion'],
    tone: '#111827'
  },
  ai21: {
    key: 'ai21',
    category: 'llm',
    name: 'AI21 Labs',
    src: logos.ai21LogoUrl,
    sourceUrl: `${lobeIconSource}ai21-brand-color.svg`,
    aliases: ['ai21', 'ai21 labs', 'jamba'],
    tone: '#111827'
  }
};

export const codingAgentLogoRecords: Record<string, BrandLogoRecord> = {
  codex: {
    key: 'codex',
    category: 'codingAgent',
    name: 'Codex',
    src: logos.codexLogoUrl,
    sourceUrl: `${lobeIconSource}codex-color.svg`,
    aliases: ['codex', 'openai codex', 'codex cli', 'codex agent', 'chatgpt codex'],
    tone: '#3941ff'
  },
  claudeCode: {
    key: 'claudeCode',
    category: 'codingAgent',
    name: 'Claude Code',
    src: logos.claudeCodeLogoUrl,
    sourceUrl: `${lobeIconSource}claudecode-color.svg`,
    aliases: [
      'claude code',
      'claude-code',
      'claudecode',
      'anthropic claude code',
      'claude code cli'
    ],
    tone: '#d97757'
  },
  opencode: {
    key: 'opencode',
    category: 'codingAgent',
    name: 'OpenCode',
    src: logos.opencodeLogoUrl,
    sourceUrl: 'https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons/svg/opencode.svg',
    aliases: ['opencode', 'open code', 'sst opencode'],
    tone: '#211e1e'
  },
  openclaw: {
    key: 'openclaw',
    category: 'codingAgent',
    name: 'OpenClaw',
    src: logos.openclawLogoUrl,
    sourceUrl: `${lobeIconSource}openclaw-color.svg`,
    aliases: ['openclaw', 'open claw'],
    tone: '#dc2626'
  },
  trae: {
    key: 'trae',
    category: 'codingAgent',
    name: 'TRAE',
    src: logos.traeLogoUrl,
    sourceUrl: `${lobeIconSource}trae-color.svg`,
    aliases: ['trae', 'trae ide'],
    tone: '#16a34a'
  },
  cline: {
    key: 'cline',
    category: 'codingAgent',
    name: 'Cline',
    src: logos.clineLogoUrl,
    sourceUrl: `${lobeIconSource}cline.svg`,
    aliases: ['cline', 'cline bot', 'cline vscode', 'cline extension'],
    tone: '#635bff'
  },
  codingAgent: {
    key: 'codingAgent',
    category: 'codingAgent',
    name: 'Coding Agent',
    src: logos.codingAgentLogoUrl,
    sourceUrl: 'local:frontend/src/client/shared/assets/logos/coding-agents/coding-agent.svg',
    aliases: [
      'coding agent',
      'coding-agent',
      'code agent',
      'ai coding',
      '其他工具',
      'other',
      'custom coding agent',
      'openai compatible coding agent',
      'cursor',
      'windsurf',
      'github copilot',
      'copilot',
      'aider',
      'continue',
      'codeium',
      'gemini cli',
      'qwen code'
    ],
    tone: '#4f46e5'
  }
};

export const brandLogoRecords: Record<string, BrandLogoRecord> = {
  ...communicationLogoRecords,
  ...codingAgentLogoRecords,
  ...llmProviderLogoRecords
};

export const brandLogoList = Object.values(brandLogoRecords);

const exactLogoAliasIndex = new Map<string, BrandLogoRecord>();

for (const logo of brandLogoList) {
  for (const alias of [logo.key, logo.name, ...logo.aliases]) {
    exactLogoAliasIndex.set(normalizeBrandToken(alias), logo);
  }
}

const genericModelProviderCandidates = new Set([
  'openaicompatible',
  'openai兼容',
  '兼容openai',
  'compatiblemode',
  'custom',
  '自定义',
  'unknown',
  'tenantmanaged',
  '租户控制台托管'
]);

export function resolveCommunicationLogo(...candidates: Array<string | undefined | null>) {
  return resolveBrandLogo('communication', candidates, false);
}

export function resolveProviderIdentityLogo(...candidates: Array<string | undefined | null>) {
  return resolveBrandLogo('llm', candidates, false);
}

export function resolveModelProviderLogo(...candidates: Array<string | undefined | null>) {
  return resolveBrandLogo('llm', candidates, true);
}

export function resolveCodingAgentLogo(...candidates: Array<string | undefined | null>) {
  return resolveBrandLogo('codingAgent', candidates, false);
}

export function brandFallbackInitial(label?: string) {
  const text = label?.trim();
  if (!text) return '?';
  return Array.from(text)[0].toUpperCase();
}

function resolveBrandLogo(
  category: BrandLogoCategory,
  candidates: Array<string | undefined | null>,
  allowPartialMatch: boolean
) {
  const modelSeriesLogo = allowPartialMatch && resolvePriorityModelSeriesLogo(category, candidates);
  if (modelSeriesLogo) return modelSeriesLogo;

  for (const candidate of candidates) {
    const normalized = normalizeBrandToken(candidate);
    if (!normalized) continue;
    const exact = exactLogoAliasIndex.get(normalized);
    if (exact?.category === category) return exact;
  }

  if (!allowPartialMatch) return undefined;

  for (const candidate of candidates) {
    const normalized = normalizeBrandToken(candidate);
    if (!normalized || genericModelProviderCandidates.has(normalized)) continue;
    const partial = bestPartialLogoMatch(category, normalized);
    if (partial) return partial;
  }

  return undefined;
}

function resolvePriorityModelSeriesLogo(
  category: BrandLogoCategory,
  candidates: Array<string | undefined | null>
) {
  if (category !== 'llm') return undefined;

  for (const candidate of candidates) {
    const normalized = normalizeBrandToken(candidate);
    if (!normalized) continue;
    if (isQwenSeriesToken(normalized)) return llmProviderLogoRecords.qwen;
    if (isClaudeSeriesToken(normalized)) return llmProviderLogoRecords.claude;
  }

  return undefined;
}

function isQwenSeriesToken(normalized: string) {
  return (
    normalized.includes('qwen') ||
    normalized === 'qwq' ||
    normalized.includes('通义千问') ||
    normalized.includes('tongyi')
  );
}

function isClaudeSeriesToken(normalized: string) {
  return normalized.includes('claude');
}

function bestPartialLogoMatch(category: BrandLogoCategory, normalizedCandidate: string) {
  const matches = brandLogoList
    .filter((logo) => logo.category === category)
    .flatMap((logo) =>
      [logo.key, logo.name, ...logo.aliases]
        .map((alias) => normalizeBrandToken(alias))
        .filter((alias) => alias.length >= 3)
        .filter(
          (alias) => normalizedCandidate.includes(alias) || alias.includes(normalizedCandidate)
        )
        .map((alias) => ({ logo, score: alias.length }))
    )
    .sort((a, b) => b.score - a.score);

  return matches[0]?.logo;
}

function normalizeBrandToken(value?: string | null) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}
