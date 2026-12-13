import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  MOBILE_UI_REPLACED,
  excludedMobileUiModules
} from '../apps/mobile/scripts/mobile-ui-replacements.mjs';

it('replaces only modules that exist, with stand-ins that exist', () => {
  for (const { original, replacement } of MOBILE_UI_REPLACED) {
    expect(existsSync(join(process.cwd(), original)), original).toBe(true);
    expect(existsSync(join(process.cwd(), replacement)), replacement).toBe(true);
  }
});

it('recognizes a bundled module of an excluded package', () => {
  expect(
    excludedMobileUiModules([
      '/repo/node_modules/monaco-editor/esm/vs/editor/editor.api.js',
      '/repo/node_modules/@flowgram.ai/free-layout-editor/dist/index.js',
      '/repo/src/client/components/advanced/CodeEditorRuntime.plain.tsx',
      '/repo/node_modules/@excalidraw/excalidraw/dist/prod/index.js'
    ])
  ).toEqual([
    '/repo/node_modules/monaco-editor/esm/vs/editor/editor.api.js',
    '/repo/node_modules/@flowgram.ai/free-layout-editor/dist/index.js'
  ]);
});
