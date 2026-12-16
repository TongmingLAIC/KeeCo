import { StatusNotice } from '@keeco/components/basic/StatusNotice';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { copyTextToClipboard as copyText } from '@keeco/components/basic';
import { Button as ControlButton } from '@keeco/components/basic/Controls';
import { BrandLogoAvatar } from '@keeco/components/basic/BrandLogoAvatar';
import { App, Alert, Button, Card, Skeleton } from '@keeco/components/basic';
import {
  Bot,
  Code2,
  Copy,
  Cpu,
  KeyRound,
  Layers,
  Settings2,
  Wand2,
  Zap,
  type LucideIcon
} from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { useEffect, useMemo, useState } from 'react';
import { type AuthorizedModel, type CostByCurrency, type UsageBreakdown } from '@keeco/shared/api';
import { resolveCodingAgentLogo, useBranding, type BrandLogoRecord } from '@keeco/shared/branding';
import { formatCostByCurrency, formatTokens, isNativeChannelReady } from '@keeco/shared/domain';
import { useSelfModels, useSelfUsage } from '@keeco/shared/hooks';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { GuestAccessEmpty } from '@keeco/components/advanced/auth/GuestAccess';
import { useSignedIn } from '@keeco/shared/auth/useSignedIn';
import remarkGfm from 'remark-gfm';
import claudeCodeTutorial from './coding-agent-docs/claude-code.md?raw';
import clineTutorial from './coding-agent-docs/cline.md?raw';
import codebuddyTutorial from './coding-agent-docs/codebuddy.md?raw';
import codexTutorial from './coding-agent-docs/codex.md?raw';
import cursorTutorial from './coding-agent-docs/cursor.md?raw';
import opencodeTutorial from './coding-agent-docs/opencode.md?raw';
import openclawTutorial from './coding-agent-docs/openclaw.md?raw';
import otherTutorial from './coding-agent-docs/other.md?raw';
import qoderTutorial from './coding-agent-docs/qoder.md?raw';
import traeTutorial from './coding-agent-docs/trae.md?raw';

type CodingAgentDocKey =
  | 'config'
  | 'codex'
  | 'claude-code'
  | 'codebuddy'
  | 'cursor'
  | 'opencode'
  | 'openclaw'
  | 'qoder'
  | 'trae'
  | 'cline'
  | 'other';

interface CodingToolDoc {
  key: Exclude<CodingAgentDocKey, 'config'>;
  name: string;
  description: string;
  protocolNote?: string;
  icon: LucideIcon;
  logoKey?: string;
  tone: string;
}

interface UsageTotalsLite {
  requestCount: number;
  totalTokens: number;
  costCents: number;
  costByCurrency?: CostByCurrency[];
}

const DOC_PLATFORM_ORIGIN_TOKEN = '{{PLATFORM_ORIGIN}}';
const DOC_OPENAI_GATEWAY_PATH = '/api/gateway/v1';
const DOC_ANTHROPIC_GATEWAY_PATH = '/api/gateway/anthropic';
const DOC_FALLBACK_PLATFORM_ORIGIN = 'https://gateway.example.org';
const DOC_API_KEY_ENV_NAME = 'KEECO_MAAS_API_KEY';
const DOC_API_KEY_ENV_REF = '$KEECO_MAAS_API_KEY';
const DOC_API_KEY_PLACEHOLDER = '<your-api-key>';
const DOC_MODEL_PLACEHOLDER = '<authorized-model-id>';
const DOC_CLAUDE_MODEL_PLACEHOLDER = '<authorized-model-id>';
export const CODING_AGENT_CONFIG_ANCHOR = 'coding-agent-config';
export const CODING_AGENT_API_KEYS_ANCHOR = 'coding-agent-api-keys';
export const PROFILE_API_KEYS_PATH = '/profile/api-keys';

const codingToolTutorials: Record<Exclude<CodingAgentDocKey, 'config'>, string> = {
  codex: codexTutorial,
  'claude-code': claudeCodeTutorial,
  codebuddy: codebuddyTutorial,
  cursor: cursorTutorial,
  opencode: opencodeTutorial,
  openclaw: openclawTutorial,
  qoder: qoderTutorial,
  trae: traeTutorial,
  cline: clineTutorial,
  other: otherTutorial
};

const codingToolDocs: CodingToolDoc[] = [
  {
    key: 'codex',
    name: 'Codex',
    description:
      'OpenAI Codex CLI / 桌面编程助手，适合本地仓库理解、代码修改、测试修复和长任务执行。',
    icon: Code2,
    logoKey: 'codex',
    tone: 'blue'
  },
  {
    key: 'claude-code',
    name: 'Claude Code',
    description: 'AI 终端编程助手，适合命令行内自然语言开发、代码解释、测试修复与重构。',
    protocolNote:
      'Claude Code 使用平台 Anthropic Messages 兼容入口，Base URL 不同于 Codex、Cursor、Cline 这类 OpenAI-compatible 工具。',
    icon: Wand2,
    logoKey: 'claudeCode',
    tone: 'orange'
  },
  {
    key: 'codebuddy',
    name: 'CodeBuddy',
    description:
      '腾讯云 AI 编程命令行工具，适合通过 models.json 接入平台 OpenAI 兼容模型并在终端中执行代码任务。',
    icon: Bot,
    logoKey: 'codingAgent',
    tone: 'violet'
  },
  {
    key: 'cursor',
    name: 'Cursor',
    description: 'AI 编程编辑器，适合在 IDE 内使用 Chat、补全和 Agent 模式接入平台授权模型。',
    icon: Code2,
    logoKey: 'codingAgent',
    tone: 'blue'
  },
  {
    key: 'opencode',
    name: 'OpenCode',
    description: '开源 AI 编程代理工具，适合在终端或编辑器中接入自定义 OpenAI 兼容模型。',
    icon: Cpu,
    logoKey: 'opencode',
    tone: 'dark'
  },
  {
    key: 'openclaw',
    name: 'OpenClaw',
    description: '开源、自托管个人 AI 助手，适合长期运行、消息渠道联动和企业内网部署。',
    icon: Bot,
    logoKey: 'openclaw',
    tone: 'red'
  },
  {
    key: 'qoder',
    name: 'Qoder / Roo Code',
    description:
      'IDE 与 Roo Code 扩展组合，适合在编辑器内通过 OpenAI Compatible Provider 接入平台模型。',
    icon: Wand2,
    logoKey: 'codingAgent',
    tone: 'purple'
  },
  {
    key: 'trae',
    name: 'TRAE',
    description: '智能 IDE，适合在编辑器内完成代码补全、项目问答、Agent 编辑和调试辅助。',
    icon: Zap,
    logoKey: 'trae',
    tone: 'green'
  },
  {
    key: 'cline',
    name: 'Cline',
    description: 'VS Code 内的智能编程代理，适合文件编辑、命令执行、浏览器任务和多步骤修复。',
    icon: Layers,
    logoKey: 'cline',
    tone: 'purple'
  },
  {
    key: 'other',
    name: '其他工具',
    description: '支持 OpenAI-compatible 的智能 IDE、终端代理、模型路由器或企业自研工具。',
    icon: Code2,
    logoKey: 'codingAgent',
    tone: 'violet'
  }
];

function normalizeCodingAgentSection(section?: string): CodingAgentDocKey {
  if (!section || section === 'config') return 'config';
  return codingToolDocs.some((doc) => doc.key === section)
    ? (section as CodingAgentDocKey)
    : 'config';
}

export default function CodingAgentPage() {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [routeQuery] = useSearchParams();
  const location = useLocation();
  const section =
    routeQuery.get('section') ??
    (location.pathname.startsWith('/maas/coding-agent/')
      ? decodeURIComponent(location.pathname.split('/').filter(Boolean)[2] ?? '')
      : undefined);
  const navigate = useNavigate();
  const { t } = useTranslation();
  const signedIn = useSignedIn();
  const modelsQuery = useSelfModels({ enabled: signedIn });
  // 按租户结算周期统计，与额度入账口径一致。
  const usageQuery = useSelfUsage({ period: 'billing' }, { enabled: signedIn });
  const models = modelsQuery.data ?? [];
  const codingReadyModels = useMemo(
    () => models.filter((model) => model.codingAgentReady === true),
    [models]
  );
  const activeKey = normalizeCodingAgentSection(section);
  const codingUsage = useMemo(
    () => aggregateKeyUsage(usageQuery.data?.byApiKey),
    [usageQuery.data?.byApiKey]
  );

  useEffect(() => {
    if (activeKey !== 'config') return;
    const anchor = location.hash.replace(/^#/, '');
    if (!anchor || ![CODING_AGENT_CONFIG_ANCHOR, CODING_AGENT_API_KEYS_ANCHOR].includes(anchor)) {
      return;
    }
    if (typeof window === 'undefined') return;
    window.requestAnimationFrame(() => {
      document.getElementById(anchor)?.scrollIntoView({
        behavior: 'smooth',
        block: 'start'
      });
    });
  }, [activeKey, location.hash]);

  if (!signedIn) {
    return (
      <div className="coding-agent-page-state">
        <GuestAccessEmpty description={t('auth.catalogAfterLogin')} />
      </div>
    );
  }

  if (modelsQuery.isLoading && !modelsQuery.data) {
    return (
      <div className="coding-agent-page-state">
        <Card className="panel coding-agent-state-card">
          <Skeleton active paragraph={{ rows: 6 }} />
        </Card>
      </div>
    );
  }

  if (modelsQuery.isError && !modelsQuery.data) {
    const errorMessage =
      modelsQuery.error instanceof Error
        ? modelsQuery.error.message
        : '授权模型暂时加载失败，请稍后重试。';
    return (
      <div className="coding-agent-page-state">
        <Card className="panel coding-agent-state-card">
          <Alert
            showIcon
            type="error"
            title={interfaceCopy('授权模型加载失败')}
            description={
              <div className="coding-agent-page-error-action">
                <StatusNotice as="span" tone="info">
                  {errorMessage}
                </StatusNotice>
                <Button size="small" onClick={() => void modelsQuery.refetch()}>
                  {interfaceCopy('重试')}
                </Button>
              </div>
            }
          />
        </Card>
      </div>
    );
  }

  return (
    <div className="maas-page coding-agent-page">
      <CodingAgentMaaSRail
        activeKey={activeKey}
        onSelectMaaSSection={(key) => navigate(`/maas#maas-${key}`)}
        onSelectCodingSection={(key) =>
          navigate(`/maas/coding-agent?section=${encodeURIComponent(key)}`)
        }
      />

      <main className="maas-main coding-agent-main">
        {activeKey === 'config' ? (
          <CodingAgentConfig usage={codingUsage} usageLoading={usageQuery.isLoading} />
        ) : (
          <CodingToolDocument
            doc={codingToolDocs.find((doc) => doc.key === activeKey) ?? codingToolDocs[0]}
            models={codingReadyModels}
            modelsLoading={modelsQuery.isLoading}
          />
        )}
      </main>
    </div>
  );
}

function CodingAgentMaaSRail({
  activeKey,
  onSelectMaaSSection,
  onSelectCodingSection
}: {
  activeKey: CodingAgentDocKey;
  onSelectMaaSSection: (key: string) => void;
  onSelectCodingSection: (key: CodingAgentDocKey) => void;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <aside className="maas-left-rail" aria-label={interfaceCopy('MaaS 页面菜单')}>
      <div className="maas-left-rail-menu">
        <div className="maas-rail-section">
          <strong>{interfaceCopy('模型服务')}</strong>
          <div className="maas-rail-list">
            <CodingAgentRailButton
              icon={Layers}
              title={interfaceCopy('模型目录')}
              onClick={() => onSelectMaaSSection('catalog')}
            />
          </div>
        </div>

        <div className="maas-rail-section">
          <strong>{interfaceCopy('接入服务')}</strong>
          <div className="maas-rail-list">
            <CodingAgentRailButton
              icon={KeyRound}
              title={interfaceCopy('调用接入')}
              onClick={() => onSelectMaaSSection('access')}
            />
          </div>
        </div>

        <div className="maas-rail-section">
          <strong>{interfaceCopy('接入AI工具')}</strong>
          <div className="maas-rail-list">
            <CodingAgentRailButton
              active={activeKey === 'config'}
              icon={Settings2}
              title={interfaceCopy('API Key 与用量')}
              onClick={() => onSelectCodingSection('config')}
            />
          </div>
        </div>
      </div>
    </aside>
  );
}

function CodingAgentRailButton({
  active = false,
  icon: Icon,
  logo,
  onClick,
  title,
  variant = 'default'
}: {
  active?: boolean;
  icon: LucideIcon;
  logo?: BrandLogoRecord | null;
  onClick: () => void;
  title: string;
  variant?: 'default' | 'child';
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <ControlButton
      aria-label={title}
      className={`maas-rail-item${variant === 'child' ? ' maas-rail-item-child' : ''}${
        active ? ' maas-rail-item-active' : ''
      }`}
      title={title}
      htmlType="button"
      onClick={onClick}
    >
      <span className="maas-rail-icon">
        {logo ? (
          <CodingAgentRailLogo icon={Icon} logo={logo} size={variant === 'child' ? 14 : 16} />
        ) : (
          <Icon size={variant === 'child' ? 14 : 16} />
        )}
      </span>
      <span className="maas-rail-label">{title}</span>
    </ControlButton>
  );
}

function CodingAgentRailLogo({
  icon: Icon,
  logo,
  size
}: {
  icon: LucideIcon;
  logo: BrandLogoRecord;
  size: number;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [failed, setFailed] = useState(false);
  if (failed) return <Icon size={size} />;
  return (
    <BrandLogoAvatar
      imgClassName="maas-rail-logo-img"
      logo={logo}
      onError={() => setFailed(true)}
    />
  );
}

function CodingAgentConfig({
  usage,
  usageLoading
}: {
  usage: UsageTotalsLite;
  usageLoading: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const navigate = useNavigate();

  return (
    <section id={CODING_AGENT_CONFIG_ANCHOR} className="coding-agent-config-card">
      <h1>{interfaceCopy('API Key 与用量')}</h1>
      <section id={CODING_AGENT_API_KEYS_ANCHOR} className="coding-agent-key-panel">
        <h2>{interfaceCopy('接入 Coding 工具')}</h2>
        <p className="maas-card-description">
          {interfaceCopy('在个人中心创建 API Key，选择需要调用的模型。')}
        </p>
        <div className="coding-agent-key-actions">
          <Button type="primary" onClick={() => navigate(PROFILE_API_KEYS_PATH)}>
            {interfaceCopy('前往个人中心')}
          </Button>
          <Button href="/docs/app/coding-agent">{interfaceCopy('配置文档')}</Button>
        </div>
      </section>

      <section className="coding-agent-usage-panel">
        <h2>{interfaceCopy('本结算周期 API Key 用量')}</h2>
        {usageLoading ? (
          <div className="coding-agent-usage-skeleton" aria-busy="true" role="status">
            {Array.from({ length: 3 }).map((_, index) => (
              <div className="coding-agent-usage-skeleton-card" key={index}>
                <Skeleton active paragraph={{ rows: 1 }} title={{ width: '52%' }} />
              </div>
            ))}
          </div>
        ) : (
          <div className="coding-agent-usage-grid">
            <Metric label={interfaceCopy('请求数')} value={usage.requestCount} />
            <Metric label={interfaceCopy('Token 用量')} value={formatTokens(usage.totalTokens)} />
            <Metric
              label={interfaceCopy('费用')}
              value={formatCostByCurrency(usage.costByCurrency, usage.costCents)}
            />
          </div>
        )}
      </section>
    </section>
  );
}

function CodingAgentToolLogo({ doc }: { doc: CodingToolDoc }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [failed, setFailed] = useState(false);
  const Icon = doc.icon;
  const logo = resolveCodingAgentLogo(doc.logoKey, doc.name, doc.key);
  return (
    <span className={`coding-agent-tool-logo coding-agent-tool-logo-${doc.tone}`}>
      {logo && !failed ? (
        <BrandLogoAvatar
          imgClassName="coding-agent-tool-logo-img"
          logo={logo}
          onError={() => setFailed(true)}
        />
      ) : (
        <Icon size={34} />
      )}
    </span>
  );
}

function CodingToolDocument({
  doc,
  models,
  modelsLoading
}: {
  doc: CodingToolDoc;
  models: AuthorizedModel[];
  modelsLoading: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const navigate = useNavigate();
  const { message } = App.useApp();
  const { profile: branding } = useBranding();
  const platformOrigin = useMemo(getPlatformOrigin, []);
  const codexModels = useMemo(
    () => (doc.key === 'codex' ? models.filter(isCodexResponsesModel) : []),
    [doc.key, models]
  );
  const claudeModels = useMemo(
    () => (doc.key === 'claude-code' ? models.filter(isClaudeMessagesModel) : []),
    [doc.key, models]
  );
  const snippet = useMemo(
    () => codingToolSnippet(doc, platformOrigin, branding.productName),
    [branding.productName, doc, platformOrigin]
  );
  const tutorial = useMemo(
    () =>
      materializeCodingAgentTutorial(
        codingToolTutorials[doc.key],
        platformOrigin,
        branding.productName
      ),
    [branding.productName, doc.key, platformOrigin]
  );

  async function copySnippet() {
    const copied = await copyText(snippet);
    if (copied) {
      void message.success(`${doc.name} 配置已复制`);
      return;
    }
    void message.error('复制失败，请手动复制');
  }

  return (
    <Card
      className="panel coding-agent-docs-card"
      title={
        <span className="maas-card-title">
          <Layers size={17} />
          {doc.name}
          {interfaceCopy(' 文档')}
        </span>
      }
    >
      <article className="coding-agent-doc-body">
        <header className="coding-agent-doc-header">
          <CodingAgentToolLogo doc={doc} />
          <div>
            <span className="coding-agent-doc-kicker">
              {interfaceCopy('Coding Agent 接入文档')}
            </span>
            <h2>{doc.name}</h2>
            <p>{doc.description}</p>
          </div>
        </header>

        {doc.protocolNote && (
          <Alert
            showIcon
            type="info"
            title={interfaceCopy('接入说明')}
            description={doc.protocolNote}
          />
        )}

        {doc.key === 'codex' && (
          <CodexModelCompatibilityAlert models={codexModels} loading={modelsLoading} />
        )}
        {doc.key === 'claude-code' && (
          <ClaudeModelCompatibilityAlert models={claudeModels} loading={modelsLoading} />
        )}

        <div className="coding-agent-doc-toolbar">
          <span>{interfaceCopy('完整教程')}</span>
          <Button
            type="text"
            className="maas-api-copy-button"
            icon={<Copy size={14} />}
            onClick={() => void copySnippet()}
          >
            {interfaceCopy('复制配置示例')}
          </Button>
        </div>

        <div className="coding-agent-doc-markdown">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              a: ({ href, children }) => {
                if (href?.startsWith('/')) {
                  return (
                    <a
                      className="coding-agent-doc-product-jump"
                      href={href}
                      onClick={(event) => {
                        event.preventDefault();
                        navigate(href);
                      }}
                    >
                      {children}
                    </a>
                  );
                }
                return (
                  <a href={href} target="_blank" rel="noreferrer">
                    {children}
                  </a>
                );
              }
            }}
          >
            {tutorial}
          </ReactMarkdown>
        </div>
      </article>
    </Card>
  );
}

function CodexModelCompatibilityAlert({
  models,
  loading
}: {
  models: AuthorizedModel[];
  loading: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (loading) {
    return (
      <Alert
        className="coding-agent-doc-model-alert"
        showIcon
        type="info"
        title={interfaceCopy('正在读取 Codex 可用模型')}
      />
    );
  }
  if (models.length === 0) {
    return (
      <Alert
        className="coding-agent-doc-model-alert"
        showIcon
        type="warning"
        title={interfaceCopy('当前没有可用于 Codex 的模型')}
        description={interfaceCopy(
          '请联系管理员配置支持 OpenAI Responses API 的模型服务，然后重试。'
        )}
      />
    );
  }
  return (
    <Alert
      className="coding-agent-doc-model-alert"
      showIcon
      type="success"
      title={interfaceCopy('当前可用于 Codex 的模型')}
      description={
        <div>
          <div>{interfaceCopy('请将下列模型 ID 填入 Codex 配置，不能使用展示名称：')}</div>
          <div className="coding-agent-doc-model-list">
            {models.map((model) => (
              <div key={model.modelId}>
                <strong>{model.displayName}</strong>：<code>{model.modelId}</code>
              </div>
            ))}
          </div>
        </div>
      }
    />
  );
}

function ClaudeModelCompatibilityAlert({
  models,
  loading
}: {
  models: AuthorizedModel[];
  loading: boolean;
}) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  if (loading) {
    return (
      <Alert
        className="coding-agent-doc-model-alert"
        showIcon
        type="info"
        title={interfaceCopy('正在读取 Claude Code 可用模型')}
      />
    );
  }
  if (models.length === 0) {
    return (
      <Alert
        className="coding-agent-doc-model-alert"
        showIcon
        type="warning"
        title={interfaceCopy('当前没有可用于 Claude Code 的模型')}
        description={interfaceCopy(
          '请联系管理员配置支持 Anthropic Messages API 的模型服务，然后重试。'
        )}
      />
    );
  }
  return (
    <Alert
      className="coding-agent-doc-model-alert"
      showIcon
      type="success"
      title={interfaceCopy('当前可用于 Claude Code 的模型')}
      description={
        <div>
          <div>{interfaceCopy('请将下列模型 ID 填入 Claude Code 配置：')}</div>
          <div className="coding-agent-doc-model-list">
            {models.map((model) => (
              <div key={model.modelId}>
                <strong>{model.displayName}</strong>：<code>{model.modelId}</code>
              </div>
            ))}
          </div>
        </div>
      }
    />
  );
}

function isCodexResponsesModel(model: AuthorizedModel) {
  return isNativeChannelReady(model, 'openai.responses');
}

function isClaudeMessagesModel(model: AuthorizedModel) {
  return isNativeChannelReady(model, 'anthropic.messages');
}

function Metric({ label, value }: { label: string; value: string | number }) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  return (
    <span>
      <small>{label}</small>
      <strong>{value}</strong>
    </span>
  );
}

function aggregateKeyUsage(items?: UsageBreakdown[]): UsageTotalsLite {
  const out: UsageTotalsLite = {
    requestCount: 0,
    totalTokens: 0,
    costCents: 0,
    costByCurrency: []
  };
  const costs = new Map<string, number>();
  for (const item of items ?? []) {
    out.requestCount += item.requestCount;
    out.totalTokens += item.totalTokens;
    out.costCents += item.costCents;
    for (const cost of item.costByCurrency ?? []) {
      costs.set(cost.currency, (costs.get(cost.currency) ?? 0) + cost.costCents);
    }
  }
  out.costByCurrency = [...costs.entries()].map(([currency, costCents]) => ({
    currency: currency as CostByCurrency['currency'],
    costCents
  }));
  return out;
}

function getPlatformOrigin() {
  if (typeof window === 'undefined') return DOC_FALLBACK_PLATFORM_ORIGIN;

  const { origin, protocol, host } = window.location;
  if (origin && origin !== 'null') return origin;
  if (protocol && host) return `${protocol}//${host}`;
  return DOC_FALLBACK_PLATFORM_ORIGIN;
}

function buildGatewayUrl(platformOrigin: string, gatewayPath: string) {
  return `${platformOrigin.replace(/\/+$/, '')}${gatewayPath}`;
}

function materializeCodingAgentTutorial(
  tutorial: string,
  platformOrigin: string,
  brandName: string
) {
  return tutorial
    .split(DOC_PLATFORM_ORIGIN_TOKEN)
    .join(platformOrigin.replace(/\/+$/, ''))
    .split('{{PRODUCT_NAME}}')
    .join(sanitizeSnippetBrandName(brandName));
}

function codingToolSnippet(doc: CodingToolDoc, platformOrigin: string, brandName: string) {
  const baseUrl = buildGatewayUrl(platformOrigin, DOC_OPENAI_GATEWAY_PATH);
  const anthropicBaseUrl = buildGatewayUrl(platformOrigin, DOC_ANTHROPIC_GATEWAY_PATH);
  const displayBrandName = sanitizeSnippetBrandName(brandName);
  const quotedBrandName = JSON.stringify(displayBrandName);
  const common = `# ${displayBrandName} / ${doc.name}
provider: openai-compatible
baseUrl: ${baseUrl}
apiKeyEnv: ${DOC_API_KEY_ENV_NAME}
model: ${DOC_MODEL_PLACEHOLDER}
modelsUrl: ${baseUrl}/models
chatCompletionsUrl: ${baseUrl}/chat/completions`;

  switch (doc.key) {
    case 'codex':
      return `${common}

# Codex Desktop
settings.provider: Custom OpenAI-compatible
settings.baseUrl: ${baseUrl}
settings.apiKey: ${DOC_API_KEY_PLACEHOLDER}
settings.model: ${DOC_MODEL_PLACEHOLDER}

# Codex CLI 0.142.5 config
model_provider = "tongming-maas"
model = "${DOC_MODEL_PLACEHOLDER}"

[model_providers.tongming-maas]
name = ${quotedBrandName}
base_url = "${baseUrl}"
env_key = "${DOC_API_KEY_ENV_NAME}"
wire_api = "responses"

	# Codex CLI 0.142.5 posts to:
	responses_url = "${baseUrl}/responses"`;
    case 'claude-code':
      return `# ${displayBrandName} / ${doc.name}
provider: anthropic-messages-compatible
anthropicBaseUrl: ${anthropicBaseUrl}
apiKeyEnv: ${DOC_API_KEY_ENV_NAME}
model: ${DOC_CLAUDE_MODEL_PLACEHOLDER}
healthProbeUrl: ${anthropicBaseUrl}/
	messagesUrl: ${anthropicBaseUrl}/v1/messages
	countTokensUrl: ${anthropicBaseUrl}/v1/messages/count_tokens
	countTokensBilling: "estimate only; billable usage is recorded by /v1/messages"

# Claude Code 2.1.196
export ${DOC_API_KEY_ENV_NAME}="${DOC_API_KEY_PLACEHOLDER}"
export ANTHROPIC_API_KEY="${DOC_API_KEY_ENV_REF}"
export ANTHROPIC_AUTH_TOKEN="${DOC_API_KEY_ENV_REF}"
export ANTHROPIC_BASE_URL="${anthropicBaseUrl}"
export ANTHROPIC_MODEL="${DOC_CLAUDE_MODEL_PLACEHOLDER}"
export ANTHROPIC_DEFAULT_HAIKU_MODEL="${DOC_CLAUDE_MODEL_PLACEHOLDER}"
export ANTHROPIC_DEFAULT_SONNET_MODEL="${DOC_CLAUDE_MODEL_PLACEHOLDER}"
export ANTHROPIC_DEFAULT_OPUS_MODEL="${DOC_CLAUDE_MODEL_PLACEHOLDER}"

# ~/.claude/settings.json 中的 env 会覆盖终端里的同名变量。
# 临时切换网关时，用 --settings 显式覆盖 Base URL 和默认模型。
claude --settings '{"env":{"ANTHROPIC_BASE_URL":"${anthropicBaseUrl}","ANTHROPIC_MODEL":"${DOC_CLAUDE_MODEL_PLACEHOLDER}","ANTHROPIC_DEFAULT_HAIKU_MODEL":"${DOC_CLAUDE_MODEL_PLACEHOLDER}","ANTHROPIC_DEFAULT_SONNET_MODEL":"${DOC_CLAUDE_MODEL_PLACEHOLDER}","ANTHROPIC_DEFAULT_OPUS_MODEL":"${DOC_CLAUDE_MODEL_PLACEHOLDER}"}}' --model "${DOC_CLAUDE_MODEL_PLACEHOLDER}"`;
    case 'codebuddy':
      return `${common}

# ~/.codebuddy/models.json
{
  "models": [
    {
      "id": "${DOC_MODEL_PLACEHOLDER}",
      "name": ${JSON.stringify(`${displayBrandName} ${DOC_MODEL_PLACEHOLDER}`)},
      "vendor": ${quotedBrandName},
      "apiKey": "\${${DOC_API_KEY_ENV_NAME}}",
      "url": "${baseUrl}/chat/completions",
      "maxInputTokens": 128000,
      "maxOutputTokens": 8192,
      "supportsToolCall": true
    }
  ],
  "availableModels": ["${DOC_MODEL_PLACEHOLDER}"]
}

export ${DOC_API_KEY_ENV_NAME}="${DOC_API_KEY_PLACEHOLDER}"
codebuddy
/model`;
    case 'cursor':
      return `${common}

# Cursor Settings -> Models
Add Model: ${DOC_MODEL_PLACEHOLDER}
OpenAI API Key: ${DOC_API_KEY_PLACEHOLDER}
Override OpenAI Base URL: ${baseUrl}
Verify: enabled

# Use the added model in Chat / Composer / Agent before running a coding task.`;
    case 'opencode':
      return `${common}

# OpenCode provider profile
providers.keeco.type: openai-compatible
providers.keeco.baseURL: ${baseUrl}
providers.keeco.apiKeyEnv: ${DOC_API_KEY_ENV_NAME}
providers.keeco.models.default: ${DOC_MODEL_PLACEHOLDER}
stream: true`;
    case 'qoder':
      return `${common}

# Qoder + Roo Code
Extension: Roo Code
API Provider: OpenAI Compatible
Base URL: ${baseUrl}
API Key: ${DOC_API_KEY_PLACEHOLDER}
Model id: ${DOC_MODEL_PLACEHOLDER}
Auto-approve commands: off

# Start with a read-only task, then enable edits only after reviewing the plan.`;
    case 'openclaw':
      return `${common}

# OpenClaw model provider
models.provider: keeco
models.providers.keeco.type: openai-compatible
models.providers.keeco.baseUrl: ${baseUrl}
models.providers.keeco.apiKeyEnv: ${DOC_API_KEY_ENV_NAME}
models.defaultModel: ${DOC_MODEL_PLACEHOLDER}`;
    case 'trae':
      return `${common}

# TRAE custom provider
providerName: ${quotedBrandName}
providerType: OpenAI Compatible
baseUrl: ${baseUrl}
apiKey: ${DOC_API_KEY_PLACEHOLDER}
chatModel: ${DOC_MODEL_PLACEHOLDER}
agentModel: ${DOC_MODEL_PLACEHOLDER}`;
    case 'cline':
      return `${common}

# Cline VS Code extension
API Provider: OpenAI Compatible
Base URL: ${baseUrl}
API Key: ${DOC_API_KEY_PLACEHOLDER}
Model id: ${DOC_MODEL_PLACEHOLDER}
Supports streaming: true`;
    case 'other':
      return `${common}

# Generic OpenAI-compatible client
Authorization: Bearer <your-api-key>
GET ${baseUrl}/models
POST ${baseUrl}/chat/completions
body.model: ${DOC_MODEL_PLACEHOLDER}
body.messages[0].role: user`;
    default:
      return common;
  }
}

function sanitizeSnippetBrandName(brandName: string) {
  return brandName.trim().replace(/[\r\n\t]+/g, ' ');
}
