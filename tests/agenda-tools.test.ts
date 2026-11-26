import { expect, it, vi } from 'vitest';
import { companionTaskAllows, h2hAllows } from '@keeco/contracts';
import { agendaTools } from '@keeco/plugins/agenda';
it('keeps calendar capabilities behind delegation rather than the legacy chat ceiling', () => {
  for (const tool of ['agenda.events.read', 'agenda.events.create']) {
    expect(h2hAllows(tool)).toBe(false);
    expect(companionTaskAllows(tool, [])).toBe(false);
    expect(companionTaskAllows(tool, [tool])).toBe(true);
  }
});
it('rejects incomplete event input and missing execution authority before resolving a domain service', async () => {
  const resolve = vi.fn(() => undefined);
  const authorize = vi.fn(async () => {
    throw new Error('missing execution authority');
  });
  const createTool = agendaTools(resolve, authorize).find(
    (tool) => tool.id === 'agenda.events.create'
  )!;
  await expect(
    createTool.run({ title: '会议', date: '2026-10-29' }, undefined as never)
  ).rejects.toThrow();
  expect(authorize).not.toHaveBeenCalled();
  await expect(
    createTool.run(
      { title: '会议', startsAt: '2026-12-01T10:00:00+08:00', endsAt: '2026-12-01T11:00:00+08:00' },
      undefined as never
    )
  ).rejects.toThrow();
  expect(resolve).not.toHaveBeenCalled();
});
it('states the one-year read window in the schema instead of refusing at run time', () => {
  const read = agendaTools(
    () => undefined,
    async () => {
      throw new Error('unused');
    }
  ).find((tool) => tool.id === 'agenda.events.read')!;
  const from = '2026-01-01T00:00:00+08:00';
  const until = (days: number) => new Date(Date.parse(from) + days * 86_400_000).toISOString();
  expect(read.schema.safeParse({ from, until: until(1) }).success).toBe(true);
  expect(read.schema.safeParse({ from, until: until(366) }).success).toBe(true);
  const tooLong = read.schema.safeParse({ from, until: until(367) });
  expect(tooLong.success).toBe(false);
  expect(read.schema.safeParse({ from: '2026-01-02T00:00:00+08:00', until: from }).success).toBe(
    false
  );
});
