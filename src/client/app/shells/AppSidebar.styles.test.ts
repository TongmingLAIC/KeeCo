import { readStyles } from '../../shared/test/readStyles';
import { resolve } from 'node:path';
import postcss from 'postcss';
import { describe, expect, it } from 'vitest';
import { MOBILE_FORM_QUERY } from '../../shared/hooks/useMobileForm';

const sidebarStyles = readStyles(resolve(__dirname, 'AppSidebar.css'));

describe('AppSidebar compact layout', () => {
  it('opens as a floating pane that translates the content and blocks interaction', () => {
    const compactLayout = postcss
      .parse(sidebarStyles)
      .nodes.filter(
        (node) =>
          node.type === 'atrule' && node.name === 'media' && node.params === MOBILE_FORM_QUERY
      )
      .map((node) => node.toString())
      .join('\n');

    expect(compactLayout).toMatch(/position:\s*fixed/);
    expect(compactLayout).toMatch(
      /transform:\s*translateX\(\s*var\(--app-mobile-sidebar-width\)\s*\)/
    );
    expect(compactLayout).toMatch(/app-mobile-nav-dismiss/);
    expect(compactLayout).toMatch(/pointer-events:\s*none/);
    expect(compactLayout).not.toMatch(/flex-basis:\s*var\(--app-app-sidebar-width\)/);
    expect(compactLayout).toMatch(/\.app-app-sidebar-logo[\s\S]*display:\s*none/);
  });

  it('keeps the brand lockup and compact mark in the desktop sidebar chrome', () => {
    const desktopLayout = postcss
      .parse(sidebarStyles)
      .nodes.filter((node) => node.type !== 'atrule' || node.name !== 'media')
      .map((node) => node.toString())
      .join('\n');

    expect(desktopLayout).toMatch(/\.app-app-sidebar-mark-well/);
    expect(desktopLayout).toMatch(/\.app-app-sidebar-mark/);
    expect(desktopLayout).toMatch(/\.app-app-sidebar-lockup-light/);
    expect(desktopLayout).toMatch(/\.app-app-sidebar-lockup-dark/);
    expect(desktopLayout).toMatch(/\.app-app-sidebar-logo\s*\{\s*display:\s*inline-flex/);
  });
});
