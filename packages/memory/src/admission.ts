import { AsyncLocalStorage } from 'node:async_hooks';
import { PortableCallGate } from './admission-portable.js';

/** Node keeps the same async-chain admission semantics as before. */
export class CallGate extends PortableCallGate {
  constructor() {
    super(new AsyncLocalStorage<PortableCallGate>());
  }
}
