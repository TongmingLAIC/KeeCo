import { readStyles } from '@keeco/shared/test/readStyles';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const styles = readStyles(resolve(dirname(fileURLToPath(import.meta.url)), 'FilesWorkbench.css'));

describe('files workbench tab panel height', () => {
  it('fills the workbench column through the portal slot', () => {
    expect(styles).toMatch(
      /\.files-workbench-content\s*>\s*\.workspace-tabs-slot\s+\.sess-tabs[^{]*\{[^}]*height:\s*100%/s
    );
    expect(styles).not.toMatch(/\.files-workbench-content\s*>\s*\.sess-tabs\s*[,{]/);
    expect(styles).not.toMatch(/\.workspace-tabs-slot\s*>\s*\.sess-tabs\s*[,{]/);
  });

  it('keeps the browser in the workbench column without a side directory rail', () => {
    expect(styles).not.toMatch(/\.files-workbench-with-navigation/);
    expect(styles).toMatch(/\.files-workbench-content\s*\{[^}]*flex:\s*1/s);
    expect(styles).toMatch(/\.files-workbench-browser\[hidden\]\s*\{[^}]*display:\s*none/s);
  });
});
