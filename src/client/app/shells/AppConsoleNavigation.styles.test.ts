import { readStyles } from '../../shared/test/readStyles';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOBILE_FORM_QUERY } from '../../shared/hooks/useMobileForm';

const navigationStyles = readStyles(resolve(__dirname, 'AppConsoleNavigation.css'));

describe('AppConsoleNavigation compact deck home', () => {
  it('overlays the nav toggle instead of reserving a header row', () => {
    const compactStart = navigationStyles.indexOf(`@media ${MOBILE_FORM_QUERY}`);
    expect(compactStart).toBeGreaterThan(-1);
    const compactLayout = navigationStyles.slice(compactStart);

    expect(compactLayout).toMatch(
      /\.app-header-shell\.app-site-shell\.app-site-shell-deck-home\s*\{[^}]*--app-header-height:\s*0px\s*!important/s
    );
    expect(compactLayout).toMatch(
      /\.app-site-shell-deck-home\s*>\s*\.app-header-topbar-deck-home\.app-site-header\s*\{[^}]*position:\s*absolute/s
    );
    expect(compactLayout).toMatch(/--app-deck-home-nav-inset:\s*2\.75rem/);
  });
});
