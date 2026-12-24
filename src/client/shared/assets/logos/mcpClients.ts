import type { McpClientKind } from '@keeco/contracts';
import { externalAgentIcons } from './coding-agents';
import { claudeLogoUrl, geminiLogoUrl, qwenLogoUrl } from './index';

export const mcpClientLogoUrls: Record<Exclude<McpClientKind, 'copilot-cli'>, string> = {
  ...externalAgentIcons,
  'claude-desktop': claudeLogoUrl,
  'gemini-cli': geminiLogoUrl,
  'qwen-code': qwenLogoUrl
};
