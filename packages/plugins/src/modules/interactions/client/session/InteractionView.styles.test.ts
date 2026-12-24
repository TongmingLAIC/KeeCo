import { readStyles } from '@keeco/shared/test/readStyles';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';

const styles = readStyles(resolve(__dirname, 'InteractionView.css'));

function rules(selector: string) {
  return postcss
    .parse(styles)
    .nodes.filter((node) => node.type === 'rule' && node.selector === selector)
    .map((node) => node.toString())
    .join('\n');
}

describe('browser control card', () => {
  it('floats over the page surface outside the toolbar', () => {
    expect(rules('.browser-control-anchor')).toMatch(/pointer-events:\s*none/);
    const card = rules('.browser-control-card');
    expect(card).toMatch(/position:\s*absolute/);
    expect(card).toMatch(/inset-inline-end:\s*var\(--keeco-space-3\)/);
    expect(card).toMatch(/pointer-events:\s*auto/);
    expect(styles).not.toMatch(/\.workspace-browser-toolbar[^{]*\.browser-control-card/);
  });

  it('stacks in narrow panels so it covers less of the page top row', () => {
    const narrow = postcss
      .parse(styles)
      .nodes.filter(
        (node) =>
          node.type === 'atrule' &&
          node.name === 'container' &&
          node.params === '(max-width: 30rem)'
      )
      .map((node) => node.toString())
      .join('\n');
    expect(narrow).toMatch(/\.browser-control-card\s*\{[^}]*flex-direction:\s*column/);
  });

  it('collapses to a square that keeps the shared button sizing', () => {
    const collapsed = rules(".browser-control-card[data-mode='human']");
    expect(collapsed).toMatch(/padding:\s*var\(--keeco-space-1\)/);
    // Widths and heights come from the shared control styles, never from the card.
    expect(rules('.browser-control-card .workspace-browser-handoff')).not.toMatch(
      /(min-)?(width|height)\s*:/
    );
    expect(styles).not.toMatch(
      /\.browser-control-card\[data-mode='human'\]\s+\.workspace-browser-handoff/
    );
  });
});
