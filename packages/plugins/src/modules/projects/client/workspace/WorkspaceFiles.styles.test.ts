import { readStyles } from '@keeco/shared/test/readStyles';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const styles = readStyles(resolve(dirname(fileURLToPath(import.meta.url)), 'WorkspaceFiles.css'));

/**
 * WorkspaceTabs portals the shared `aside.sess-tabs` into `.workspace-tabs-slot`
 * through the retained portal's extra `display: contents` container, rather
 * than rendering it as a direct child of
 * `.files-workbench-content`. A fill rule aimed at
 * `.files-workbench-content > .sess-tabs` never matches that tree, so the tab
 * panel keeps its intrinsic height: the office status bar floats above a dead
 * strip at the viewport bottom (PPT bottom bar occupying several rows, #252).
 */
describe('files workbench tab panel height', () => {
  it('fills the workbench column through the portal slot', () => {
    expect(styles).toMatch(
      /\.files-workbench-content\s*>\s*\.workspace-tabs-slot\s+\.sess-tabs[^{]*\{[^}]*height:\s*100%/s
    );
    expect(styles).not.toMatch(/\.files-workbench-content\s*>\s*\.sess-tabs\s*[,{]/);
    expect(styles).not.toMatch(/\.workspace-tabs-slot\s*>\s*\.sess-tabs\s*[,{]/);
  });

  it('docks the personal file directory right of the file list', () => {
    expect(styles).toMatch(
      /\.files-workbench-with-navigation\s*\{[^}]*flex-direction:\s*row-reverse/s
    );
  });
});
