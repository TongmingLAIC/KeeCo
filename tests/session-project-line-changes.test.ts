import { expect, it } from 'vitest';
import { lineChangeStat } from '../packages/session/src/project-line-changes.js';

it('counts the lines a change added and removed', () => {
  expect(lineChangeStat('a\nb\nc\n', 'a\nB\nc\nd\n')).toEqual({ added: 2, removed: 1 });
  expect(lineChangeStat('a\nb\n', 'a\nb\n')).toEqual({ added: 0, removed: 0 });
  expect(lineChangeStat('a\nb\n', 'a\nb')).toEqual({ added: 1, removed: 1 });
});

it('counts a created file as added lines and a deleted one as removed lines', () => {
  expect(lineChangeStat(null, 'a\nb\n')).toEqual({ added: 2, removed: 0 });
  expect(lineChangeStat(null, '')).toEqual({ added: 0, removed: 0 });
  expect(lineChangeStat('a\nb\n', null)).toEqual({ added: 0, removed: 2 });
  expect(lineChangeStat(null, null)).toEqual({ added: 0, removed: 0 });
});

it('keeps CRLF line endings as single lines', () => {
  expect(lineChangeStat('a\r\nb\r\n', 'a\r\nB\r\nc\r\n')).toEqual({ added: 2, removed: 1 });
});

it('counts an insertion inside a line as the line replaced', () => {
  const before = Array.from({ length: 500 }, (_, index) => `line ${index}\n`).join('');
  const after = before.replace('line 250\n', 'line 250 edited\n') + 'appended\n';
  expect(lineChangeStat(before, after)).toEqual({ added: 2, removed: 1 });
});

it('reports nothing when a comparison outlives its budget', () => {
  // Two unrelated blocks of many lines: a bounded comparison gives up rather than guess.
  const left = Array.from({ length: 20000 }, (_, index) => `left ${index} ${Math.sin(index)}\n`);
  const right = Array.from({ length: 20000 }, (_, index) => `right ${index} ${Math.cos(index)}\n`);
  expect(lineChangeStat(left.join(''), right.join(''))).toBeUndefined();
});
