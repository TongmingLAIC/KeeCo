import { expect, it } from 'vitest';
import {
  AutomationDispatcher,
  type AutomationExecutionPort,
  type AutomationStore
} from '@keeco/automation';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it('settles close() cleanly when an in-flight runOnce() fails and on repeated close() calls', async () => {
  const gate = deferred<number>();
  const store = {
    materializeDue: () => gate.promise,
    claim: async () => null
  } as unknown as AutomationStore;
  const execution = {} as AutomationExecutionPort;

  const dispatcher = new AutomationDispatcher(store, execution);
  const inFlight = dispatcher.runOnce();
  const closing = dispatcher.close();

  gate.reject(new Error('transient store outage'));

  await expect(inFlight).rejects.toThrow('transient store outage');
  await expect(closing).resolves.toBeUndefined();
  await expect(dispatcher.close()).resolves.toBeUndefined();
  await expect(dispatcher.runOnce()).rejects.toThrow('Automation dispatcher is closed');
});
