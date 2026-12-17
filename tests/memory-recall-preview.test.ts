import { expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { contextPolicyPlugin } from '@keeco/harness';
import { CoreMemoryError, previewMemoryRecall } from '@keeco/plugins/memory/portable';
import { teamMethodBlock } from '@keeco/plugins/memory/public';
import type { MemoryDocumentView } from '@keeco/contracts';

it.each(['changed', 'revoked'] as const)(
  'rechecks document authority after preview selection: %s',
  async (failure) => {
    const context = new Context();
    const fiber = context.plugin(contextPolicyPlugin);
    await fiber;
    let selected = false;
    const scope = { kind: 'personal' as const, id: 'account' };
    try {
      const service = {
        async document(): Promise<MemoryDocumentView> {
          if (selected && failure === 'revoked') throw new CoreMemoryError('memory_denied');
          return {
            updatedAt: null,
            revision: selected ? 2 : 1,
            enabled: true,
            private: true,
            memory: { text: '每周四下午复盘' }
          };
        }
      };
      await expect(
        previewMemoryRecall(
          service,
          {},
          { query: '周四安排', scopes: [scope], maxBytes: 16384 },
          {
            async select(...args) {
              const selection = await context.contextPolicy.select(...args);
              selected = true;
              return selection;
            }
          },
          new AbortController().signal
        )
      ).rejects.toMatchObject({
        code: failure === 'changed' ? 'memory_conflict' : 'memory_denied'
      });
    } finally {
      await fiber.dispose();
    }
  }
);

it('previews only matching team method sections and preserves ordinary text', async () => {
  const context = new Context();
  const fiber = context.plugin(contextPolicyPlugin);
  await fiber;
  try {
    const method = teamMethodBlock({ name: '月度核算', scenes: ['月报'], steps: '列出差额。' });
    const other = teamMethodBlock({ name: '访谈', scenes: ['调研'], steps: '记录原话。' });
    const service = {
      async document() {
        return {
          updatedAt: null,
          revision: 1,
          enabled: true,
          private: false,
          memory: { text: '通用正文\n' + method + '\n' + other }
        };
      }
    };
    const preview = (query: string) =>
      previewMemoryRecall(
        service,
        {},
        { query, scopes: [{ kind: 'team', id: 'org' }], maxBytes: 16384 },
        context.contextPolicy,
        new AbortController().signal
      );
    const first = await preview('准备月报');
    expect(first.records[0]?.text).toContain(method);
    expect(first.records[0]?.text).not.toContain(other);
    expect((await preview('准备月报，不用团队方法')).records[0]?.text?.trim()).toBe('通用正文');
  } finally {
    await fiber.dispose();
  }
});
