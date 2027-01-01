import { expect, it, vi } from 'vitest';
import { SlotCore, type SlotEntry } from './slotCore';

const source = { installationId: 'one', moduleId: 'example', generation: '1', version: '1.0.0' };
function entry(
  name: string,
  id: string,
  options: Partial<SlotEntry<string>> = {}
): SlotEntry<string> {
  return {
    token: Symbol(id),
    name,
    id,
    source,
    order: 0,
    priority: 0,
    legacy: false,
    value: id,
    ...options
  };
}

it('selects priority within a cell and sorts winners by order then their registration sequence', () => {
  const core = new SlotCore<string>();
  const { handle } = core.declare({ name: 'list', kind: 'list', scope: 'root' });
  core.add(entry('list', 'a', { priority: 2, value: 'shadow' }));
  core.add(entry('list', 'b'));
  const remove = core.add(entry('list', 'a', { value: 'winner' }));
  core.add(entry('list', 'first', { order: -1 }));
  expect(core.select(handle).map((value) => value.value)).toEqual(['first', 'b', 'winner']);
  expect(() => core.add(entry('list', 'a'))).toThrow('该优先级已注册插槽候选');
  remove();
  expect(core.select(handle).map((value) => value.value)).toEqual(['first', 'shadow', 'b']);
});

it('requires an eligible installation before comparing overlapping providers', () => {
  const core = new SlotCore<string>();
  const { handle } = core.declare({ name: 'viewer', kind: 'keyed', scope: 'session' });
  core.add(entry('viewer', 'a', { key: 'pdf' }));
  core.add(
    entry('viewer', 'b', {
      key: 'pdf',
      priority: -100,
      source: { ...source, installationId: 'two' }
    })
  );
  expect(() => core.select(handle, { entryKey: 'pdf' })).toThrow('需要选择插槽提供方：viewer');
  expect(
    core.select(handle, { entryKey: 'pdf', installationId: 'one' }).map((value) => value.value)
  ).toEqual(['a']);
  expect(core.select(handle, { entryKey: 'image' })).toEqual([]);
});

it('uses single semantics independent of contribution IDs', () => {
  const core = new SlotCore<string>();
  const { handle } = core.declare({ name: 'single', kind: 'single', scope: 'root' });
  core.add(entry('single', 'a', { priority: 3 }));
  core.add(entry('single', 'b'));
  expect(core.select(handle).map((value) => value.value)).toEqual(['b']);
  expect(() => core.add(entry('single', 'c'))).toThrow('该优先级已注册插槽候选');
});

it('keeps shipped binding keys distinct from backend installation identities', () => {
  const core = new SlotCore<string>();
  const { handle } = core.declare({ name: 'viewer', kind: 'keyed', scope: 'session' });
  core.add(
    entry('viewer', 'bundled', {
      key: 'pdf',
      source: {
        moduleId: 'office',
        bundledPluginKey: 'office',
        version: '1.0.0',
        generation: 'one'
      }
    })
  );
  core.add(entry('viewer', 'installed', { key: 'pdf' }));
  expect(() => core.select(handle, { entryKey: 'pdf' })).toThrow('需要选择插槽提供方：viewer');
  expect(
    core.select(handle, { entryKey: 'pdf', bundledPluginKey: 'office' }).map((value) => value.value)
  ).toEqual(['bundled']);
  expect(
    core.select(handle, { entryKey: 'pdf', installationId: 'one' }).map((value) => value.value)
  ).toEqual(['installed']);
});

it('waits for declarations, releases effects on collapse and reinjects only for a new lifetime', () => {
  const core = new SlotCore<string>();
  const cleaned = vi.fn();
  const effect = vi.fn(() => {
    const remove = core.add(entry('list', 'a'));
    return () => {
      remove();
      cleaned();
    };
  });
  const stop = core.inject('list', effect);
  expect(effect).not.toHaveBeenCalled();
  const first = core.declare({ name: 'list', kind: 'list', scope: 'root' });
  expect(effect).toHaveBeenCalledTimes(1);
  core.select(first.handle);
  expect(effect).toHaveBeenCalledTimes(1);
  first.dispose();
  expect(cleaned).toHaveBeenCalledTimes(1);
  expect(core.snapshot()).toEqual([]);
  const second = core.declare({ name: 'list', kind: 'list', scope: 'root' });
  expect(effect).toHaveBeenCalledTimes(2);
  expect(() => core.select(first.handle)).toThrow('插槽渲染句柄不再被拥有');
  expect(() => core.select({ ...second.handle })).toThrow('插槽渲染句柄不再被拥有');
  stop();
  stop();
  second.dispose();
  expect(cleaned).toHaveBeenCalledTimes(2);
});

it('keeps children while a parent is shadowed and recursively retires them when its owner leaves', () => {
  const core = new SlotCore<string>();
  const root = core.declare({ name: 'root', kind: 'single', scope: 'root' });
  const parent = entry('root', 'parent', { priority: 5 });
  const remove = core.add(parent);
  const child = core.declare({ name: 'child', kind: 'list', scope: 'root' }, parent.token);
  const aborted = vi.fn();
  const nested = entry('child', 'nested', { onRemove: aborted });
  core.add(nested);
  const grandchild = core.declare(
    { name: 'grandchild', kind: 'list', scope: 'root' },
    nested.token
  );
  core.add(entry('root', 'replacement'));
  expect(core.select(root.handle)[0]?.id).toBe('replacement');
  expect(core.isLive(child.handle)).toBe(true);
  expect(() => core.declare({ name: 'child', kind: 'list', scope: 'root' })).toThrow(
    '插槽已声明：child'
  );
  remove();
  expect(aborted).toHaveBeenCalledOnce();
  expect(core.isLive(child.handle)).toBe(false);
  expect(core.isLive(grandchild.handle)).toBe(false);
});

it('clears all candidates even if an effect cleanup throws', () => {
  const core = new SlotCore<string>();
  const declaration = core.declare({ name: 'list', kind: 'list', scope: 'root' });
  core.inject('list', () => () => {
    throw new Error('cleanup');
  });
  const aborted = vi.fn();
  core.add(entry('list', 'a', { onRemove: aborted }));
  expect(() => declaration.dispose()).toThrow('cleanup');
  expect(core.snapshot()).toEqual([]);
  expect(aborted).toHaveBeenCalledOnce();
});

it('preserves legacy identity ordering and rejects undeclared or invalid native contributions', () => {
  const core = new SlotCore<string>();
  expect(() => core.add(entry('list', 'a'))).toThrow('插槽未声明：list');
  const { handle } = core.declare({ name: 'list', kind: 'list', scope: 'root' });
  expect(() => core.add(entry('list', 'a', { priority: NaN }))).toThrow('无效的插槽顺序');
  core.add(entry('list', 'z', { legacy: true }));
  core.add(entry('list', 'a', { legacy: true }));
  expect(core.select(handle).map((value) => value.value)).toEqual(['a', 'z']);
  expect(() => core.add(entry('another-slot', 'a', { legacy: true }))).toThrow('UI 贡献已注册');
});

it('runs nested injections once and releases cleanup returned after a reentrant owner removal', () => {
  const core = new SlotCore<string>();
  const root = core.declare({ name: 'root', kind: 'single', scope: 'root' });
  const parent = entry('root', 'parent');
  const removeParent = core.add(parent);
  const nested = vi.fn(() => undefined);
  const cleanup = vi.fn();
  core.inject('child', () => {
    core.inject('child', nested);
    removeParent();
    return cleanup;
  });
  const child = core.declare({ name: 'child', kind: 'list', scope: 'root' }, parent.token);
  expect(nested).toHaveBeenCalledOnce();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(core.isLive(child.handle)).toBe(false);
  expect(core.select(root.handle)).toEqual([]);
});
