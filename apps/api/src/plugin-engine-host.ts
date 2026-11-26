import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type {
  PluginEngine,
  PluginEngineCall,
  PluginEngineRegistration
} from '@keeco/plugins/composition/engine-contracts';
export type {
  PluginEngine,
  PluginEngineCall,
  PluginEngineRegistration
} from '@keeco/plugins/composition/engine-contracts';
export class PluginEngineHost {
  private readonly engines = new Map<string, Promise<PluginEngine>>();
  private readonly activeCalls = new Set<Promise<unknown>>();
  private closed = false;
  constructor(
    private readonly options: {
      evidenceDirectory: string;
      onError?(error: unknown): void;
      withHost?<T>(
        input: PluginEngineCall,
        registration: PluginEngineRegistration,
        task: (host: {
          call(operation: string, arguments_: unknown): Promise<unknown>;
        }) => Promise<T>
      ): Promise<T>;
      withBrowser<T>(
        input: PluginEngineCall,
        task: (page: unknown, assertCurrent: () => Promise<void>) => Promise<T>
      ): Promise<T>;
    }
  ) {}

  /** An activation owns its loaded engines; resource policy remains the host's. */
  fork() {
    return new PluginEngineHost(this.options);
  }

  private async call(
    input: PluginEngineCall,
    registration: PluginEngineRegistration,
    engine: PluginEngine
  ) {
    const check = async () => {
      input.signal.throwIfAborted();
      await input.assertCurrent();
    };
    await check();
    if (registration.resources === 'host') {
      if (!this.options.withHost) throw Error('app_engine_host_unavailable');
      const value = await this.options.withHost(input, registration, (host) =>
        engine.call({
          host,
          toolName: input.toolName,
          arguments: structuredClone(input.arguments),
          invocationId: input.invocation.callId,
          runId: input.invocation.runId,
          signal: input.signal,
          assertCurrent: check,
          ...(input.revoked ? { revoked: input.revoked } : {})
        })
      );
      await check();
      return value;
    }
    const value = await this.options.withBrowser(input, async (page, resourceCheck) => {
      const assertCurrent = async () => {
        await check();
        await resourceCheck();
      };
      await assertCurrent();
      const result = await engine.call({
        page,
        toolName: input.toolName,
        arguments: structuredClone(input.arguments),
        invocationId: input.invocation.callId,
        runId: input.invocation.runId,
        signal: input.signal,
        assertCurrent,
        ...(input.revoked ? { revoked: input.revoked } : {})
      });
      await assertCurrent();
      return result;
    });
    await check();
    return value;
  }

  async invokeBundle(input: PluginEngineCall, registration: PluginEngineRegistration) {
    if (!input.bundleGuard) throw Error('plugin_dispatch_required');
    const work = this.engine(input, registration).then((engine) =>
      this.call(input, registration, engine)
    );
    this.activeCalls.add(work);
    try {
      return await work;
    } finally {
      this.activeCalls.delete(work);
    }
  }
  private async engine(input: PluginEngineCall, registration: PluginEngineRegistration) {
    if (this.closed) throw Error('app_engine_closed');
    await input.assertCurrent();
    const bytes = await readFile(registration.entry);
    if (createHash('sha256').update(bytes).digest('hex') !== registration.sha256)
      throw Error('app_engine_adapter_changed');
    const key = `${input.installationId}:${input.executableId}:${registration.sha256}`;
    let engine = this.engines.get(key);
    if (!engine) {
      engine = (async () => {
        const module = await import(pathToFileURL(registration.entry).href);
        if (typeof module.createPluginEngine !== 'function')
          throw Error('app_engine_adapter_invalid');
        const evidenceDirectory = join(this.options.evidenceDirectory, input.installationId);
        await mkdir(evidenceDirectory, { recursive: true, mode: 0o700 });
        const value = await module.createPluginEngine({
          configuration: structuredClone(registration.configuration),
          evidenceDirectory
        });
        if (!value || typeof value.call !== 'function') throw Error('app_engine_adapter_invalid');
        return value as PluginEngine;
      })();
      this.engines.set(key, engine);
      void engine.catch(() => this.engines.delete(key));
    }
    const instance = await engine;
    if (this.closed) throw Error('app_engine_closed');
    return instance;
  }
  async close() {
    this.closed = true;
    await Promise.allSettled([...this.activeCalls]);
    const engines = [...this.engines.values()];
    this.engines.clear();
    for (const instance of engines) {
      try {
        await (await instance).dispose?.();
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }
}
