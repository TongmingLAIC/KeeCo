import { describe, expect, it, vi } from 'vitest';
import { i18n, setupI18n } from './i18n';
import { interfaceCopy } from './interfaceCopy';

describe('interfaceCopy', () => {
  it('falls back to the key before i18n is initialized', async () => {
    vi.resetModules();
    const { default: i18next } = await import('i18next');
    const uninitialized = i18next.createInstance();
    vi.doMock('./i18n', async (importOriginal) => {
      const actual = await importOriginal<typeof import('./i18n')>();
      return { ...actual, i18n: uninitialized };
    });
    try {
      const { interfaceCopy: copyBeforeInit } = await import('./interfaceCopy');
      expect(copyBeforeInit('今天')).toBe('今天');
      expect(copyBeforeInit(' 今天 ')).toBe(' 今天 ');
      expect(copyBeforeInit('   ')).toBe('   ');
    } finally {
      vi.doUnmock('./i18n');
      vi.resetModules();
    }
  });

  it('translates known keys and preserves whitespace and missing-key fallbacks', async () => {
    setupI18n('zh-CN');
    const previous = i18n.language || 'zh-CN';
    try {
      expect(interfaceCopy(' 工作流开始节点 ', undefined, 'zh-CN')).toBe(' 开始 ');
      expect(interfaceCopy('{{count}} 个会话', { count: 1 }, 'en-US')).toBe('1 conversation');
      expect(interfaceCopy('{{count}} 个会话', { count: 2 }, 'en-US')).toBe('2 conversations');
      await i18n.changeLanguage('en-US');
      expect(interfaceCopy('今天')).toBe('Today');
      expect(interfaceCopy(' 昨天 ')).toBe(' Yesterday ');
      expect(interfaceCopy('不存在的界面文案键')).toBe('不存在的界面文案键');
    } finally {
      await i18n.changeLanguage(previous);
    }
  });

  it('falls back to the key when i18n.t returns undefined', () => {
    const tSpy = vi.spyOn(i18n, 't').mockReturnValue(undefined as never);
    try {
      expect(interfaceCopy(' 今天 ')).toBe(' 今天 ');
    } finally {
      tSpy.mockRestore();
    }
  });
});
