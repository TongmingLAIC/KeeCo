import { describe, expect, it } from 'vitest';
import {
  resolveCodingAgentLogo,
  resolveModelProviderLogo,
  resolveProviderIdentityLogo
} from '@keeco/shared/brandLogos';
import { externalAgentIcon, externalAgentProfile } from './assets/logos/coding-agents';
import { mcpClientLogoUrls } from './assets/logos/mcpClients';

it('prefers the adapter mark and reuses the matching brand when none was declared', () => {
  expect(externalAgentIcon({ provider: 'codex', icon: '/plugin.svg' })).toBe('/plugin.svg');
  expect(externalAgentIcon({ provider: 'codex' })).toBe(resolveCodingAgentLogo('codex')?.src);
  expect(externalAgentProfile('deepseek-harness').avatarUrl).toBe(
    resolveModelProviderLogo('deepseek')?.src
  );
  expect(externalAgentProfile('__proto__')).toEqual({ name: '外部智能体' });
});

it('distinguishes Claude Desktop from Claude Code in the MCP client picker', () => {
  expect(mcpClientLogoUrls['claude-desktop']).toBe(resolveModelProviderLogo('Claude')?.src);
  expect(mcpClientLogoUrls['claude-code']).toBe(resolveCodingAgentLogo('Claude Code')?.src);
  expect(mcpClientLogoUrls['claude-desktop']).not.toBe(mcpClientLogoUrls['claude-code']);
  expect(mcpClientLogoUrls['gemini-cli']).toBe(resolveModelProviderLogo('Gemini')?.src);
  expect(mcpClientLogoUrls['qwen-code']).toBe(resolveModelProviderLogo('Qwen')?.src);
});

describe('resolveModelProviderLogo', () => {
  it('keeps provider logos when only provider candidates are present', () => {
    expect(resolveModelProviderLogo('Anthropic')?.key).toBe('anthropic');
    expect(resolveModelProviderLogo('阿里云百炼')?.key).toBe('bailian');
    expect(resolveModelProviderLogo('glm-cn')?.key).toBe('zhipu');
    expect(resolveModelProviderLogo('智谱 Coding Plan（中国）')?.key).toBe('zhipu');
  });

  it('prefers Qwen and Claude model brand logos for model series candidates', () => {
    expect(resolveModelProviderLogo('阿里云百炼', 'qwen3.7-plus')?.key).toBe('qwen');
    expect(resolveModelProviderLogo('Anthropic', 'claude-opus-4-8')?.key).toBe('claude');
  });
});

it('uses only a registered identity for provider logos', () => {
  expect(resolveProviderIdentityLogo('bailian', 'Qwen3')?.key).toBe('bailian');
  expect(resolveProviderIdentityLogo('深度求索')?.key).toBe('deepseek');
  expect(resolveProviderIdentityLogo('openai_compatible', '内部 Qwen 代理')).toBeUndefined();
});
