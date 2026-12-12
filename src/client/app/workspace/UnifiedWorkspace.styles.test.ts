import { readStyles } from '../../shared/test/readStyles';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOBILE_FORM_QUERY } from '../../shared/hooks/useMobileForm';

const workspaceStyles = readStyles(resolve(__dirname, 'UnifiedWorkspace.css'));
const homeStyles = readStyles(resolve(__dirname, '../desktop/HomeOverview.css'));
const composerStyles = readStyles(
  resolve(__dirname, '../../components/advanced/AgentInputComposer.css')
);

/**
 * The keyboard-resize layout contract, measured on real devices: portrait
 * 412×528 with the IME open had html/body/#root at 528px but the antd App
 * wrapper (`.keeco-app`) still intrinsically sized at 666px, pushing the
 * composer below the viewport; landscape 864×360 rendered the JS compact
 * bottom nav while the CSS stayed in wide row layout. Script and CSS switch
 * on the same mobile form query (narrow OR short+coarse), and the percentage
 * height chain must pass through EVERY wrapper between #root and the unified
 * host.
 */
describe('unified workspace keyboard-resize usable height', () => {
  const compactStart = workspaceStyles.indexOf(`@media ${MOBILE_FORM_QUERY}`);

  it('anchors the compact height chain to the resized layout viewport, not dvh', () => {
    expect(compactStart).toBeGreaterThan(-1);
    const compactLayout = workspaceStyles.slice(compactStart);

    // html/body/#root pass the REAL (IME-resized) layout viewport height
    // down, and only while the unified host is the document being rendered.
    expect(compactLayout).toMatch(
      /html:has\(\.unified-workspace\.sess-root\),\s*body:has\(\.unified-workspace\.sess-root\),\s*#root:has\(\.unified-workspace\.sess-root\)\s*\{[^}]*height:\s*100%[^}]*overflow:\s*hidden/s
    );
    // The antd App wrapper and theme layer between #root and the unified
    // host must pass that height through instead of re-intrinsicing.
    expect(compactLayout).toMatch(
      /\.keeco-app:has\(\.unified-workspace\.sess-root\),\s*\.keeco-app:has\(\.unified-workspace\.sess-root\)\s*>\s*\.self-theme\s*\{[^}]*height:\s*100%[^}]*min-height:\s*0/s
    );
    // The workspace root itself follows that chain instead of the
    // keyboard-immune 100dvh.
    expect(compactLayout).toMatch(
      /\.unified-workspace-frame\s*\{[^}]*height:\s*var\(--mobile-viewport-height, 100%\)/s
    );
  });

  it('gives a landscape phone the column layout through the mobile form query', () => {
    // A short coarse landscape is 864px wide, so a width-only condition
    // leaves the script's mobile navigation inside a wide row layout.
    const columnAt = workspaceStyles.search(
      /\.unified-workspace\.sess-root\s*\{[^}]*flex-direction:\s*column/s
    );
    expect(columnAt).toBeGreaterThan(-1);
    const enclosingMedia = workspaceStyles.slice(0, columnAt).lastIndexOf('@media');
    expect(enclosingMedia).toBeGreaterThan(-1);
    expect(
      workspaceStyles.slice(enclosingMedia, columnAt).startsWith(`@media ${MOBILE_FORM_QUERY} {`)
    ).toBe(true);
  });

  it('keeps the home content yielding and the composer pinned above the fold', () => {
    // The dashboard owns the scroll; the composer never shrinks away
    // and is never pushed offscreen by taller content above it.
    expect(homeStyles).toMatch(/\.home-dashboard-grid\s*\{[^}]*flex:\s*1;[^}]*min-height:\s*0;/s);
    expect(homeStyles).toMatch(
      /\.home-dashboard-columns\s*\{[^}]*min-height:\s*0;[^}]*overflow-y:\s*auto/s
    );
    expect(homeStyles).toMatch(
      /@container home-overview \(max-width: 780px\)\s*\{[^]*?\.home-dashboard-columns\s*\{[^}]*overflow-y:\s*auto/s
    );
    expect(homeStyles).toMatch(/\.workspace-home-composer\s*\{[^}]*flex-shrink:\s*0/s);
    expect(homeStyles).toMatch(/\.workspace-home\s*\{[^}]*min-height:\s*0/s);
  });

  it('compresses the composer itself in ultra-short touch viewports without removing controls', () => {
    // At a ~122px landscape IME viewport the standard composer card
    // (~158px) cannot fit: the shared composer compresses its own paddings
    // and minimums — input row and send affordances keep their sizes —
    // while the page paddings yield the same amount.
    expect(composerStyles).toMatch(
      /@media \(max-height: 320px\) and \(pointer: coarse\)\s*\{[^]*?\.agent-input-composer\s*\{[^}]*gap:\s*6px/s
    );
    expect(composerStyles).toMatch(
      /@media \(max-height: 320px\) and \(pointer: coarse\)\s*\{[^]*?\.agent-home-composer\s*\{[^}]*min-height:\s*0/s
    );
    expect(homeStyles).toMatch(
      /@media \(max-height: 320px\) and \(pointer: coarse\)\s*\{[^]*?\.workspace-home-composer\s*\{[^}]*padding-top:\s*6px/s
    );
  });

  it('drops only the empty chrome strip and the scroll padding floor in ultra-short viewports', () => {
    // Measured on device: the chrome row renders as an EMPTY ~30px strip
    // (plus gap) above the context bar, and the scroll area's own padding
    // forms a 24px floor even at box height 0 — together ~56px that pushed
    // the send button below a 122px landscape IME viewport. The empty strip
    // carries no control; a chrome row with real controls stays visible,
    // so no capability is removed.
    expect(composerStyles).toMatch(
      /@media \(max-height: 320px\) and \(pointer: coarse\)\s*\{[^]*?\.agent-input-composer-chrome-row:empty\s*\{[^}]*display:\s*none\s*!important/s
    );
    expect(homeStyles).toMatch(
      /@media \(max-height: 320px\) and \(pointer: coarse\)\s*\{[^]*?\.workspace-home-scroll\s*\{[^}]*padding-top:\s*0;[^}]*padding-bottom:\s*0/s
    );
  });
});
