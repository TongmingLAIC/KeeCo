import { describe, expect, it } from 'vitest';
import { resolveModelProviderLogo } from '@keeco/shared/brandLogos';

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
