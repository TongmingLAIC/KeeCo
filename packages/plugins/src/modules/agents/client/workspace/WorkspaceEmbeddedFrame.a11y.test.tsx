import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { WorkspaceEmbeddedFrame } from './WorkspaceEmbeddedFrame';

afterEach(() => {
  cleanup();
});

describe('WorkspaceEmbeddedFrame accessibility and responsive contract', () => {
  it('exposes focusable region, aria label, and fluid width without fixed page width', () => {
    const { container } = render(
      <div style={{ width: 390 }}>
        <WorkspaceEmbeddedFrame
          title="工作区"
          serviceName="webui"
          stableUrl="/instances/rt-1/"
          embeddedUrl="/instances/rt-1/sophclaw/webui"
          presentation="embedded_frame"
        />
      </div>
    );
    const region = screen.getByRole('region', { name: '工作区' });
    expect(region.tabIndex).toBe(0);
    expect(region.getAttribute('aria-label')).toBe('工作区');
    region.focus();
    expect(document.activeElement).toBe(region);
    const root = container.querySelector('[data-workspace-frame-root="true"]') as HTMLElement;
    expect(root.style.width).toBe('100%');
    expect(['0', '0px']).toContain(root.style.minWidth);
    expect(root.getAttribute('style') ?? '').not.toMatch(/(?:^|;)\s*(?:max-)?width:\s*\d+px/);
  });

  it('does not render an iframe when the ServiceRoute target is unauthorized', () => {
    render(
      <WorkspaceEmbeddedFrame
        title="受限工作区"
        serviceName="webui"
        stableUrl="https://evil.example/x"
        embeddedUrl="https://evil.example/x"
        presentation="embedded_frame"
      />
    );
    expect(screen.queryByTitle('受限工作区')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
  });
});
