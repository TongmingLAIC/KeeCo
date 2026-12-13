import { readStyles } from '@keeco/shared/test/readStyles';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const styles = readStyles(resolve(__dirname, 'agentWorkflowAuthoring.css'));

function getRule(selector: string) {
  const escapedSelector = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = styles.match(new RegExp(`${escapedSelector}\\s*\\{([^}]*)\\}`, 's'));
  expect(match, `Missing CSS rule for ${selector}`).toBeTruthy();
  return match?.[1] ?? '';
}

describe('workflow canvas theme styles', () => {
  it('uses the active layout and container colors for the FlowGram canvas', () => {
    const rule = getRule('.agent-workbench-design-canvas-editor-host');

    expect(rule).toMatch(
      /--g-editor-background:\s*color-mix\(\s*in srgb,\s*var\(--keeco-color-bg-layout\) [\d.]+%,\s*var\(--keeco-color-bg-container\)\s*\)/
    );
    expect(rule).toContain('background: var(--g-editor-background)');
  });

  it('uses the primary theme color for the FlowGram selection', () => {
    const rule = getRule('.agent-workbench-design-canvas-editor-host');

    expect(rule).toContain('--g-selection-background: var(--keeco-color-primary)');
  });

  it('delegates editor sizing and theme states to the shared workflow fields', () => {
    expect(styles).not.toMatch(/\.cm-|\.gedit-m-prompt-editor/);
    const shared = readStyles(
      resolve(__dirname, '../../../../../../../src/client/components/advanced/WorkflowFields.css')
    );
    expect(shared).toMatch(/caret-color\s*:\s*var\(\s*--ant-color-text\s*\)/);
    expect(shared).toMatch(/border-left-color\s*:\s*var\(\s*--ant-color-text\s*\)/);
    expect(shared).toContain('.keeco-workflow-editor');
  });
});
