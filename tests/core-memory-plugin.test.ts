import { describe, it, expect, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { CallGate, CoreMemory } from '@keeco/memory';
import { createMemoryPlugin } from '@keeco/plugins/memory';
import type { EngineResult, StorageEngine } from '@keeco/storage';

function fixture(read: () => Promise<EngineResult>) {
  const db = {
    query: vi.fn(async (sql: string) =>
      sql.startsWith('SELECT * FROM memory_records') ? read() : { rows: [], changes: 0 }
    )
  };
  const core = new CoreMemory(
    db as unknown as StorageEngine,
    {
      scopes: async () => [
        { kind: 'global' as const, id: 'public', label: '全局', writable: false }
      ]
    },
    new CallGate()
  );
  return { core, db };
}
describe('CoreMemory engine lifetime', () => {
  it('hosts the shared engine directly without a legacy document service', async () => {
    const { core } = fixture(async () => ({ rows: [], changes: 0 }));
    const ctx = new Context();
    const fiber = ctx.plugin(createMemoryPlugin({ core }), {});
    await fiber;
    expect(ctx.memory.core).toBe(core);
    expect(await core.list({}, { kind: 'global', id: 'public' })).toEqual([]);
    await fiber.dispose();
    expect(core.closed).toBe(true);
    await expect(core.scopes({})).rejects.toThrow('core_memory_closed');
  });
  it('drains an admitted transaction before disposing the engine', async () => {
    let finish!: () => void;
    let settled = false;
    const { core } = fixture(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ rows: [], changes: 0 });
        })
    );
    const ctx = new Context();
    const fiber = ctx.plugin(createMemoryPlugin({ core }), {});
    await fiber;
    const read = core.list({}, { kind: 'global', id: 'public' }).finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(finish).toBeDefined());
    const disposing = fiber.dispose();
    await vi.waitFor(() => expect(core.closed).toBe(true));
    let disposed = false;
    void disposing.then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    await expect(core.scopes({})).rejects.toThrow('core_memory_closed');
    finish();
    await read;
    await disposing;
    expect(settled).toBe(true);
  });
});
