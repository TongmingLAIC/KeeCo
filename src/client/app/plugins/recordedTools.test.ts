import { expect, it } from 'vitest';
import { createRecordedTools } from './recordedTools';

it('selects a historical tool by its declared name and rejects conflicting owners', () => {
  const first = { tools: ['notes.save', 'legacy.notes.save'], decode: () => undefined };
  const second = { tools: ['calendar.save'], decode: () => undefined };
  const registry = createRecordedTools([first, second]);
  expect(registry.owner('notes.save')).toBe(first);
  expect(registry.owner('legacy.notes.save')).toBe(first);
  expect(registry.owner('calendar.save')).toBe(second);
  expect(registry.owner('unknown.save')).toBeUndefined();
  expect(() => createRecordedTools([first, { ...second, tools: ['notes.save'] }])).toThrow(
    'Duplicate recorded tool'
  );
});
