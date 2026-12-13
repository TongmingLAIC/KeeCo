import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { webWritableFromNode, type NodeByteWritable } from '@keeco/protocol-acp';

it('propagates asynchronous write errors even when target.write() returns true', async () => {
  const target: NodeByteWritable = {
    write(_chunk, callback) {
      queueMicrotask(() => callback?.(new Error('EPIPE: broken pipe')));
      return true;
    },
    end(callback) {
      callback?.();
    },
    once() {
      return this;
    }
  };

  const writer = webWritableFromNode(target).getWriter();
  await expect(writer.write(new Uint8Array([1, 2, 3]))).rejects.toThrow('EPIPE: broken pipe');
});

it('honors backpressure until drain and rejects on callback error under backpressure', async () => {
  const emitter = new EventEmitter();
  let writeCount = 0;
  const target: NodeByteWritable = {
    write(_chunk, callback) {
      writeCount += 1;
      if (writeCount === 1) {
        // Callback succeeds synchronously while returning false (backpressure)
        callback?.(null);
        return false;
      }
      queueMicrotask(() => callback?.(new Error('ERR_STREAM_DESTROYED')));
      return false;
    },
    end(callback) {
      callback?.();
    },
    once(event, listener) {
      emitter.once(event, listener);
      return this;
    },
    off(event, listener) {
      emitter.off(event, listener);
      return this;
    }
  };

  const writer = webWritableFromNode(target).getWriter();
  let firstResolved = false;
  const firstWrite = writer.write(new Uint8Array([1])).then(() => {
    firstResolved = true;
  });

  await Promise.resolve();
  expect(firstResolved).toBe(false);
  emitter.emit('drain');
  await firstWrite;
  expect(firstResolved).toBe(true);
  expect(emitter.listenerCount('drain')).toBe(0);
  expect(emitter.listenerCount('close')).toBe(0);
  expect(emitter.listenerCount('error')).toBe(0);

  await expect(writer.write(new Uint8Array([2]))).rejects.toThrow('ERR_STREAM_DESTROYED');
  expect(emitter.listenerCount('drain')).toBe(0);
  expect(emitter.listenerCount('close')).toBe(0);
  expect(emitter.listenerCount('error')).toBe(0);
});

it('rejects a backpressured write when the underlying stream errors or closes before drain', async () => {
  const pipeWithError = new PassThrough({ highWaterMark: 16 });
  pipeWithError.on('error', () => {});
  const writer1 = webWritableFromNode(pipeWithError).getWriter();
  const pending1 = writer1.write(new Uint8Array(64));
  queueMicrotask(() => pipeWithError.destroy(new Error('peer_reset')));
  await expect(pending1).rejects.toThrow('peer_reset');

  const pipeClosed = new PassThrough({ highWaterMark: 16 });
  const writer2 = webWritableFromNode(pipeClosed).getWriter();
  const pending2 = writer2.write(new Uint8Array(64));
  queueMicrotask(() => pipeClosed.destroy());
  await expect(pending2).rejects.toThrow('stream closed before drain');
}, 1_000);

it('settles close() when the underlying stream is already destroyed or destroyed mid-close', async () => {
  const destroyed = new PassThrough();
  const writer1 = webWritableFromNode(destroyed).getWriter();
  destroyed.destroy();
  await expect(writer1.close()).resolves.toBeUndefined();

  const emitter = new EventEmitter();
  const target: NodeByteWritable = {
    write(_chunk, callback) {
      callback?.(null);
      return true;
    },
    end() {
      // Simulate a stream that destroys/closes without invoking the end callback
      queueMicrotask(() => emitter.emit('close'));
    },
    once(event, listener) {
      emitter.once(event, listener);
      return this;
    },
    off(event, listener) {
      emitter.off(event, listener);
      return this;
    }
  };
  const writer2 = webWritableFromNode(target).getWriter();
  await expect(writer2.close()).resolves.toBeUndefined();
  expect(emitter.listenerCount('close')).toBe(0);
  expect(emitter.listenerCount('error')).toBe(0);
}, 1_000);

it('forwards Error abort reasons to target.destroy', async () => {
  let destroyedWith: Error | undefined;
  const target: NodeByteWritable = {
    write(_chunk, callback) {
      callback?.(null);
      return true;
    },
    end(callback) {
      callback?.();
    },
    once() {
      return this;
    },
    destroy(error) {
      destroyedWith = error;
    }
  };

  const cause = new Error('acp_cancelled');
  const writer = webWritableFromNode(target).getWriter();
  await writer.abort(cause);
  expect(destroyedWith).toBe(cause);
});
