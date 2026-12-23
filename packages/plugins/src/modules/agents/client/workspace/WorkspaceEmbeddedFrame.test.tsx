import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  WORKSPACE_EDGE_CSP_FRAME_SRC,
  WORKSPACE_EDGE_CSP_IMG_SRC,
  WORKSPACE_EDGE_PERMISSIONS_POLICY,
  WORKSPACE_EMBEDDED_FRAME_POLICY
} from '@keeco/shared/sandbox/experience';
import {
  assertSecureFrameSandbox,
  isAuthorizedFrameSrc,
  WorkspaceEmbeddedFrame
} from './WorkspaceEmbeddedFrame';

describe('WorkspaceEmbeddedFrame authorization', () => {
  it('allows same-origin relative ServiceRoute targets only', () => {
    expect(isAuthorizedFrameSrc('/instances/abc/sophclaw/webui')).toBe(true);
    expect(isAuthorizedFrameSrc('//evil.example/x')).toBe(false);
    expect(isAuthorizedFrameSrc('https://evil.example/x')).toBe(false);
    expect(isAuthorizedFrameSrc('/instances/abc?x=1')).toBe(false);
    expect(isAuthorizedFrameSrc('/instances/../escape')).toBe(false);
    expect(isAuthorizedFrameSrc('')).toBe(false);
  });

  it('never combines allow-scripts with allow-same-origin', () => {
    expect(assertSecureFrameSandbox(WORKSPACE_EMBEDDED_FRAME_POLICY.sandbox)).toBe(true);
    expect(assertSecureFrameSandbox('allow-scripts allow-same-origin')).toBe(false);
  });

  it('renders iframe allow with Feature Policy syntax, not Permissions-Policy header grammar', () => {
    render(
      <WorkspaceEmbeddedFrame
        title="工作区"
        serviceName="webui"
        stableUrl="/instances/rt-1/"
        embeddedUrl="/instances/rt-1/sophclaw/webui"
        presentation="embedded_frame"
      />
    );
    const frame = screen.getByTitle('工作区');
    expect(frame.getAttribute('sandbox')).toBe(WORKSPACE_EMBEDDED_FRAME_POLICY.sandbox);
    expect(frame.getAttribute('allow')).toBe(WORKSPACE_EMBEDDED_FRAME_POLICY.iframeAllow);
    expect(frame.getAttribute('allow')).toContain("camera 'none'");
    expect(frame.getAttribute('allow')).toContain("microphone 'none'");
    expect(frame.getAttribute('allow')).not.toContain('camera=()');
    expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
    const region = screen.getByRole('region', { name: /工作区/ });
    expect(region.getAttribute('tabindex')).toBe('0');
  });
  it('enforces CSP frame-src and Permissions-Policy at nginx and Caddy edges', () => {
    expect(WORKSPACE_EDGE_PERMISSIONS_POLICY).toBe(
      'camera=(), microphone=(self), geolocation=(), payment=()'
    );
    const repoRoot = resolve(import.meta.dirname, '../../../../../../..');
    const nginx = readFileSync(resolve(repoRoot, 'deploy/edge/nginx.conf'), 'utf8');
    const nginxHeaders = readFileSync(
      resolve(repoRoot, 'deploy/edge/nginx-security-headers.conf'),
      'utf8'
    );
    const caddy = readFileSync(resolve(repoRoot, 'deploy/edge/Caddyfile'), 'utf8');
    expect(nginx).toContain('include /etc/nginx/nginx-security-headers.conf');
    expect(nginxHeaders).toContain(`frame-src ${WORKSPACE_EDGE_CSP_FRAME_SRC}`);
    expect(nginxHeaders).toContain(`img-src ${WORKSPACE_EDGE_CSP_IMG_SRC}`);
    expect(nginxHeaders).toContain(WORKSPACE_EDGE_PERMISSIONS_POLICY);
    expect(caddy).toContain(`Content-Security-Policy`);
    expect(caddy).toContain(`frame-src ${WORKSPACE_EDGE_CSP_FRAME_SRC}`);
    expect(caddy).toContain(`img-src ${WORKSPACE_EDGE_CSP_IMG_SRC}`);
    expect(caddy).toContain(WORKSPACE_EDGE_PERMISSIONS_POLICY);
  });
});
