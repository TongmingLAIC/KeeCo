import { describe, expect, it } from 'vitest';
import {
  collaborationPurposeHomePath,
  collaborationPurposeLabel,
  collaborationPurposePath,
  parseCollaborationPurpose,
  purposeConversationInitialPrompt
} from './collaborationPurpose';

describe('collaboration purpose routing', () => {
  it('uses purpose as the only specialized route discriminator', () => {
    expect(collaborationPurposeHomePath('general')).toBe('/');
    expect(collaborationPurposeHomePath('conversion')).toBe('/?purpose=conversion');
    expect(collaborationPurposeHomePath('automation')).toBe('/?purpose=automation');
    expect(collaborationPurposePath('conversion', 'conversion-1')).toBe(
      '/?purpose=conversion&cid=conversion-1'
    );
    expect(collaborationPurposePath('automation', 'automation-1')).toBe(
      '/?purpose=automation&cid=automation-1'
    );
    expect(collaborationPurposePath('conversion')).not.toContain('target');
    expect(collaborationPurposePath('automation')).not.toContain('template');
  });

  it('defaults missing and unknown purposes to an ordinary collaboration', () => {
    expect(parseCollaborationPurpose()).toBe('general');
    expect(parseCollaborationPurpose('unknown')).toBe('general');
    expect(parseCollaborationPurpose(' conversion ')).toBe('conversion');
  });

  it('labels only specialized collaboration purposes', () => {
    expect(collaborationPurposeLabel('general')).toBeUndefined();
    expect(collaborationPurposeLabel('conversion')).toBe('能力转化');
    expect(collaborationPurposeLabel('automation')).toBe('自动化任务');
  });

  it('keeps suggestion prompts in navigation state instead of the URL', () => {
    expect(purposeConversationInitialPrompt({ initialPrompt: '  创建每日简报  ' })).toBe(
      '创建每日简报'
    );
    expect(purposeConversationInitialPrompt({ initialPrompt: 42 })).toBeUndefined();
  });
});
