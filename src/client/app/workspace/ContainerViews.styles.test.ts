import { readStyles } from '../../shared/test/readStyles';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const styles = readStyles(resolve(__dirname, 'ContainerViews.css'));
const layered = styles.slice(styles.indexOf('/* Layered tab hierarchy'));

/**
 * The user-selected two-layer tab spec, browser-tab convention: the session
 * strip is a rail one step deeper than bg-fill where inactive tabs melt away
 * and the selected tab floats as a white block; container strips stay flat
 * 28px underline tabs on white. Three stacked differences keep the layers
 * apart: rail depth, tab fill (float vs flat), height.
 */
describe('workspace tab layer hierarchy', () => {
  it('gives the primary strip a deepened rail with a floating white selected tab', () => {
    expect(layered).toMatch(
      /\.workspace-main-tabs\.keeco-editor-tab-header\[data-variant='card'\]\s*\{[^}]*flex:\s*0 0 56px[^}]*background:\s*color-mix\(in srgb, var\(--keeco-color-text-tertiary\) 14%, var\(--keeco-color-bg-fill\)\)/s
    );
    expect(layered).toMatch(
      /\.workspace-main-tabs[^{]*\.keeco-editor-tab\s*\{[^}]*height:\s*44px[^}]*min-width:\s*calc\(var\(--keeco-space-12\) \* 2 \+ var\(--keeco-space-8\)\)[^}]*padding-inline:\s*var\(--keeco-space-4\)[^}]*border-radius:\s*var\(--keeco-radius-md\)[^}]*background:\s*transparent/s
    );
    expect(layered).toMatch(
      /\.workspace-main-tabs[^{]*\.keeco-editor-tab-select\s*\{[^}]*justify-content:\s*center/s
    );
    expect(layered).toMatch(
      /\.workspace-main-tabs[^{]*\.keeco-editor-tab\[data-active='true'\]\s*\{[^}]*border-color:\s*var\(--keeco-color-split\)[^}]*background:\s*var\(--keeco-color-bg-container\)[^}]*box-shadow:\s*var\(--keeco-shadow-popup\)/s
    );
    expect(layered).toMatch(
      /\.workspace-main-tabs[^{]*\.keeco-editor-tab-select\[aria-selected='true'\]\s*\{[^}]*color:\s*var\(--keeco-color-text-heading\)/s
    );
  });

  it('hovers inactive primary tabs toward a half-transparent container wash', () => {
    expect(layered).toMatch(
      /@media \(hover: hover\)\s*\{[^]*?\.workspace-main-tabs[^{]*\.keeco-editor-tab:not\(\[data-active='true'\]\):hover\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--keeco-color-bg-container\) 50%, transparent\)/s
    );
  });

  it('keeps container strips 28px caption underline tabs without heavy fill', () => {
    expect(layered).toMatch(
      /\.workspace-container-subtabs[^{]*\.keeco-editor-tab\s*\{[^}]*height:\s*28px/s
    );
    expect(layered).toMatch(
      /\.workspace-container-subtabs[^{]*\.keeco-editor-tab-select\s*\{[^}]*font-size:\s*var\(--keeco-font-caption\)/s
    );
    expect(layered).toMatch(
      /\.workspace-container-subtabs[^{]*\.keeco-editor-tab\[data-active='true'\]\s*\{[^}]*background:\s*transparent/s
    );
    expect(layered).toMatch(/height:\s*2px;[^}]*background:\s*var\(--keeco-color-primary\)/s);
  });

  it('separates the primary strip with a split line and the sub strip with a lighter dashed rule', () => {
    expect(layered).toMatch(
      /\.workspace-container-subtabs\.keeco-editor-tab-header\[data-variant='card'\]::before\s*\{[^}]*border-bottom-style:\s*dashed/s
    );
  });

  it('collapses primary tabs to icons in narrow panes, sheds padding ultra-narrow, stops motion when reduced', () => {
    expect(layered).toMatch(/@container workspace \(max-width: 420px\)/);
    expect(layered).toMatch(
      /@container workspace \(max-width: 420px\)\s*\{[^]*?\.keeco-editor-tab-label\s*\{[^}]*display:\s*none/s
    );
    expect(layered).toMatch(
      /@container workspace \(max-width: 320px\)\s*\{[^]*?\.workspace-main-tabs[^{]*\{[^}]*padding-inline:\s*var\(--keeco-space-1\)/s
    );
    expect(layered).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
  });

  it('stays inside the token discipline', () => {
    expect(layered).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/);
    expect(layered).not.toMatch(/\.ant-[a-z]/);
    expect(layered).not.toMatch(/font-size:\s*\d/);
    expect(layered).not.toMatch(/border-radius:\s*\d/);
    // Every shadow is a sanctioned shadow token; nothing else casts depth.
    for (const shadow of layered.match(/box-shadow[^;]*;/g) ?? [])
      expect(shadow).toMatch(/var\(--keeco-shadow-(?:card|popup|modal)\)/);
  });
});
