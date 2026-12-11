import { EventEmitter } from 'node:events';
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

  await expect(writer.write(new Uint8Array([2]))).rejects.toThrow('ERR_STREAM_DESTROYED');
});
