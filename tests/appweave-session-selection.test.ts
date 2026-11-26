import { expect, it } from 'vitest';
import { readySessionSelections } from '../apps/api/src/session-catalog.js';
import { appweaveSessionPolicy } from '../packages/plugins/src/modules/appweave/session-policy.js';
import type { CordisPluginDocument } from '../apps/api/src/cordis-plugin-catalog.js';

function document(packageKey: string, installationId: string): CordisPluginDocument {
  return {
    product: { sourceNamespace: packageKey, packageKey },
    context: {
      installation: 'installed',
      health: 'available',
      admission: 'session_available'
    },
    sessionExecution: {
      selection: { installationId, controlVersion: 1, operations: ['query'] }
    }
  } as CordisPluginDocument;
}

it.each(['appweave', '@keeco/bundle-appweave', '@keeco/plugins/appweave'])(
  'selects the ready %s installation by default and keeps unrelated plugins',
  (packageKey) => {
    const native = document(packageKey, 'native');
    const other = document('other', 'other');
    expect(readySessionSelections([native, other])).toEqual([
      native.sessionExecution!.selection,
      other.sessionExecution!.selection
    ]);
    // A session never mixes two installations of the same interface.
    const second = document(packageKey, 'second');
    expect(readySessionSelections([native, second, other])).toEqual([
      other.sessionExecution!.selection
    ]);
  }
);

it('never selects the retired MCP edition', () => {
  const retired = document('appweave-mcp', 'retired');
  const other = document('other', 'other');
  expect(appweaveSessionPolicy('appweave-mcp')).toBeUndefined();
  expect(readySessionSelections([retired, other])).toEqual([other.sessionExecution!.selection]);
  expect(readySessionSelections([retired])).toEqual([]);
});

it('leaves other packages to their own families', () => {
  expect(appweaveSessionPolicy('klein')).toBeUndefined();
  expect(appweaveSessionPolicy('@keeco/plugins/appweave-generated')).toBeUndefined();
});
