import { expect, it } from 'vitest';
import { SilenceGate } from './silenceGate';

const frame = (amplitude: number) => new Int16Array(1600).fill(amplitude);

it('withholds sustained silence but keeps the sentence tail, the next onset and the connection', () => {
  const gate = new SilenceGate();
  const send = (amplitude: number, count: number) =>
    Array.from({ length: count }, () => gate.push(frame(amplitude))).flat();
  send(40, 20);
  expect(send(3000, 10)).toHaveLength(10);
  // 1.5 s of tail reaches the recognizer, then one keepalive frame per 5 s.
  const silence = send(40, 115);
  expect(silence).toHaveLength(15 + 2);
  expect(silence.at(-1)!.every((sample) => sample === 0)).toBe(true);
  // The three frames held before speech resumed are replayed ahead of it.
  expect(gate.push(frame(3000))).toHaveLength(4);
  expect(gate.skippedMs).toBe(9700);
});
