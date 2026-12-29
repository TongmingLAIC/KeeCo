import { expect, it } from 'vitest';
import {
  createModelAdapterSandbox,
  runModelAdapter
} from '../packages/model-adapters/src/providers/adapter-sandbox.js';

const invalid = { code: 'provider_invalid_response', message: 'Model adapter failed' };

it('runs only the chosen phase with detached JSON and a fresh realm on every event', async () => {
  const sandbox = createModelAdapterSandbox(`
    let count = 0;
    function request(ctx) {
      ctx.messages.push('added');
      return { messages: ctx.messages, host: [
        typeof process, typeof globalThis.require, typeof fetch, typeof console,
        typeof WebAssembly, typeof globalThis.Buffer, typeof setTimeout
      ] };
    }
    function event(ctx) { return {value: ctx.value, count: ++count}; }
    function response(ctx) { return {text: ctx.data}; }
    function poll(ctx) { return {done: ctx.status === 'ok'}; }
    function directory(ctx) { return {data: ctx.body}; }
  `);
  const text = '中文\0"); throw Error("not code"); //';
  const input = { messages: [text] };
  try {
    expect(await sandbox.run('request', input)).toEqual({
      messages: [text, 'added'],
      host: Array(7).fill('undefined')
    });
    expect(input).toEqual({ messages: [text] });
    for (const value of [1, 2]) {
      expect(await sandbox.run('event', { value })).toEqual({ value, count: 1 });
    }
    expect(await sandbox.run('response', { data: text })).toEqual({ text });
    expect(await sandbox.run('poll', { status: 'ok' })).toEqual({ done: true });
    expect(await sandbox.run('directory', { body: [text] })).toEqual({ data: [text] });
  } finally {
    await sandbox.dispose();
  }
  await expect(sandbox.run('request', {})).rejects.toMatchObject(invalid);
});

it.each([
  'throw Error(ctx.secret)',
  'return []',
  'return { value: NaN }',
  'return { get secret() { return 1 } }',
  'return { toJSON() { return {} } }',
  'return { data: /secret/ }',
  'return { text: "x".repeat(17 * 1024 * 1024) }',
  'const chunk = "x".repeat(9 * 1024 * 1024); return { parts: [chunk, chunk] }'
])('refuses non-JSON or oversized results and redacts guest failures (%s)', async (body) => {
  await expect(
    runModelAdapter(`function response(ctx) { ${body} }`, 'response', { secret: 'sensitive' })
  ).rejects.toMatchObject(invalid);
});

it('bounds the input before execution and limits memory and CPU in the guest', async () => {
  await expect(
    runModelAdapter('function request() {return {}}', 'request', {
      value: '文'.repeat(6 * 1024 * 1024)
    })
  ).rejects.toMatchObject({ code: 'provider_request_too_large', status: 413 });
  await expect(
    runModelAdapter(
      'function request() { return { size: "a".repeat(128 * 1024 * 1024).length }; }',
      'request',
      {}
    )
  ).rejects.toMatchObject(invalid);
  await expect(
    runModelAdapter('function response() { while(true) {} }', 'response', {})
  ).rejects.toMatchObject({ code: 'provider_timeout' });
});

it('cancels a running guest and rejects already cancelled work without exposing abort details', async () => {
  const controller = new AbortController();
  const sandbox = createModelAdapterSandbox(
    'function request() {return {}} function event() { while(true) {} }',
    controller.signal
  );
  try {
    await sandbox.run('request', {});
    const pending = sandbox.run('event', {});
    setTimeout(() => controller.abort(new Error('sensitive')), 15);
    const cancelled = { code: 'provider_cancelled', message: 'Model adapter cancelled' };
    await expect(pending).rejects.toMatchObject(cancelled);
    await expect(runModelAdapter('', 'request', {}, controller.signal)).rejects.toMatchObject(
      cancelled
    );
  } finally {
    await sandbox.dispose();
  }
});

it('refuses excess requests without queueing and reclaims capacity on disposal', async () => {
  const source = 'function request(ctx) { return ctx }';
  const held = Array.from({ length: 4 }, () => createModelAdapterSandbox(source));
  try {
    await Promise.all(held.map((sandbox) => sandbox.run('request', {})));
    await expect(runModelAdapter(source, 'request', {})).rejects.toMatchObject({
      code: 'provider_adapter_busy',
      status: 503
    });
  } finally {
    await Promise.all(held.map((sandbox) => sandbox.dispose()));
  }
  expect(await runModelAdapter(source, 'request', { ok: true })).toEqual({ ok: true });
});
