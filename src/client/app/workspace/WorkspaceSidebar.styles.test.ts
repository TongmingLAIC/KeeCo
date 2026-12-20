import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (path: string) => readFileSync(resolve(process.cwd(), path), 'utf8');

describe('unified sidebar scope and states', () => {
  it('scopes history rules to the unified sidebar as well as the legacy column', () => {
    const session = read('app/session/session.css');
    expect(session).toContain(':is(.sess-history, .workspace-sidebar) .sess-history-entry');
    expect(session).toContain(
      ':is(.sess-history-column, .workspace-sidebar) #session-history-list'
    );
    expect(session).toContain('.workspace-sidebar .sess-history-entry.keeco-sidebar-link--entry');
    expect(session).toContain('mask-image: linear-gradient(to right, black calc(100% - 28px), transparent)');
  });

  it('separates hover and selection with a neutral overlay, soft block, bar and weight', () => {
    const shared = read('components/advanced/SidebarNavigation.css');
    expect(shared).toContain('color-mix(in srgb, var(--keeco-color-text-body) 8%, transparent)');
    expect(shared).toContain('background: var(--keeco-color-primary-soft)');
    expect(shared).toContain("keeco-sidebar-link--entry[aria-current='page']::before");
    expect(shared).toContain('font-weight: var(--keeco-weight-strong)');
  });

  it('resets item buttons so project and pagination rows carry no default outline', () => {
    const shared = read('components/advanced/SidebarNavigation.css');
    expect(shared).toMatch(/\.keeco-sidebar-item-button\.keeco-button\.ant-btn \{[^}]*border: 0/s);
    expect(shared).toMatch(
      /\.keeco-sidebar-item-button--pagination\.keeco-button\.ant-btn \{[^}]*min-height/s
    );
  });

  it('overlays hover actions with a fade mask instead of resizing the link', () => {
    const shared = read('components/advanced/SidebarNavigation.css');
    expect(shared).not.toContain('padding-right: calc(var(--keeco-space-8) + 2px)');
    const projects = read('app/session/projects.css');
    expect(projects).toContain('.sess-project-tree-row[data-active-session]');
    expect(projects).toContain(
      'mask-image: linear-gradient(to right, black calc(100% - 60px), transparent)'
    );
  });
});
