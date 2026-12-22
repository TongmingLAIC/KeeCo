import { describe, expect, it } from 'vitest';
import { splitThinkTaggedContent } from '../src/client/shared/api/thinkTags.js';

describe('splitThinkTaggedContent', () => {
  it('keeps an ordinary reasoning block out of the reply', () => {
    expect(splitThinkTaggedContent('<think>secret</think>hello')).toEqual({
      content: 'hello',
      reasoning: 'secret'
    });
  });

  it('maps a closing tag back when case folding lengthens a character', () => {
    expect(splitThinkTaggedContent('<think>İ</think>hello')).toEqual({
      content: 'hello',
      reasoning: 'İ'
    });
    expect(splitThinkTaggedContent('İ<think>secret</think>visible')).toEqual({
      content: 'İvisible',
      reasoning: 'secret'
    });
  });
});
