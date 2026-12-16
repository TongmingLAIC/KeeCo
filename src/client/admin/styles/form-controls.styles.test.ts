import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');
describe('shared form control style boundaries', () => {
  it('leaves field geometry and states to the Ant Design theme', () => {
    const styles = read('../../components/basic/ComponentsProvider.tsx');
    expect(styles).toContain('activeShadow:');
    expect(styles).toContain('Input: fields');
    expect(styles).not.toMatch(/html \.ant-(?:modal|drawer).*\.ant-input/);
    expect(styles).not.toMatch(/caret-color|border:\s*0\s*!important/);
    const shell = read('../../app/shells/AppConsoleNavigation.css');
    expect(shell).not.toContain('input.ant-input');
    expect(shell).not.toContain('.ant-select-selector');
  });
  it('does not overwrite validation or disabled fields in dark mode', () => {
    const styles = read(
      '../../../../packages/plugins/src/modules/console-ui/client/styles/dark-mode-safety.css'
    );
    expect(styles).not.toContain('.admin-console-shell .ant-input-affix-wrapper,');
    expect(styles).not.toContain('.admin-console-shell .ant-select-selector,');
  });
  it('keeps one Ant boundary for standalone and form searches', () => {
    const styles = read('../../components/basic/UnifiedSearchInput.css');
    expect(styles).not.toMatch(/border:|box-shadow:|background:|!important/);
    expect(styles).not.toContain('tm-search-input-field');
  });
  it('loads the common controls stylesheet once', () => {
    expect(read('../styles.css')).not.toContain("@import './styles/form-controls.css'");
    expect(read('../../app/styles.css')).toContain("@import '../admin/styles/form-controls.css'");
  });
});
