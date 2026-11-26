import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { z } from 'zod';
import type { ProducerToolContext } from '../../../composition/producer-contracts.js';

/** Recording ends when the user stops it; the runtime accepts at most one hour per tool call. */
const CAPTURE_EXECUTION_TIMEOUT_MS = 60 * 60_000;

/** The sealed engine owns the argument schemas; the host only projects them as producer tools. */
export async function appweaveTools(options: ProducerToolContext & { readonly directory: string }) {
  const { definitions } = (await import(
    pathToFileURL(join(options.directory, 'engine/tools.mjs')).href
  )) as {
    definitions: [string, 'engine' | 'browser', string, z.ZodObject][];
  };
  return options.register(
    'engine/host-adapter.mjs',
    definitions.map(([id, component, description, schema]) => ({
      id,
      description,
      schema,
      sideEffect: /\.(list|read|inspect)$/.test(id) ? 'none' : 'external-unknown',
      display: { provider: '灵玑•织语', operation: description.split(/[；，。]/)[0]! },
      readOnlyBrowser: (args: Record<string, unknown>) =>
        component === 'browser' && args.mode === 'record',
      resources: component === 'browser' ? 'browser' : 'host',
      capabilities:
        id === 'appweave.skills.install'
          ? ['plugins.install']
          : id === 'appweave.skills.export'
            ? ['artifacts.write']
            : [],
      ...(id === 'appweave.capture'
        ? { executionTimeoutMs: CAPTURE_EXECUTION_TIMEOUT_MS, allowSameOriginPopups: true }
        : {})
    }))
  );
}
