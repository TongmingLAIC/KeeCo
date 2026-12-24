import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Alert } from '@keeco/components/basic';
import { useEffect, useRef, useState } from 'react';
import {
  WORKSPACE_EMBEDDED_FRAME_POLICY,
  type ExperiencePresentationMode
} from '@keeco/shared/sandbox/experience';

export interface WorkspaceEmbeddedFrameProps {
  title: string;
  serviceName: string;
  stableUrl: string;
  embeddedUrl: string;
  presentation: ExperiencePresentationMode;
  onActivity?: () => void | Promise<unknown>;
}

/**
 * Closed presentation frame for ExperienceSpec surfaces. Only embeds
 * ServiceRoute-resolved same-origin relative targets — never arbitrary
 * absolute URLs injected from surface.path.
 *
 * Isolation model: allow-scripts without allow-same-origin so the framed
 * document cannot reach the parent DOM/cookies even on same-origin URLs.
 * CSP frame-src is enforced at the frontend nginx / TLS edge, not here.
 */
export function WorkspaceEmbeddedFrame({
  title,
  serviceName,
  stableUrl,
  embeddedUrl,
  presentation,
  onActivity
}: WorkspaceEmbeddedFrameProps) {
  const interfaceLanguage = useInterfaceLanguage();
  void interfaceLanguage;
  const [ready, setReady] = useState(false);
  const reported = useRef(false);
  const src = embeddedUrl || stableUrl;

  useEffect(() => {
    if (reported.current) return;
    reported.current = true;
    void onActivity?.();
  }, [onActivity]);

  if (!src || !isAuthorizedFrameSrc(src)) {
    return (
      <Alert
        type="error"
        showIcon
        role="alert"
        title={interfaceCopy('无法打开工作区页面')}
        description={`服务“${serviceName}”尚未提供可访问的页面，请联系发布者检查配置。`}
      />
    );
  }

  return (
    <div
      role="region"
      aria-label={title}
      tabIndex={0}
      data-workspace-frame-root="true"
      data-presentation={presentation}
      style={{
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        flex: 1,
        width: '100%',
        minWidth: 0,
        minHeight: '60vh'
      }}
    >
      {!ready ? (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            zIndex: 1
          }}
        >
          <ContentState busy title={interfaceCopy('正在连接服务…')} />
        </div>
      ) : null}
      <iframe
        title={title}
        src={src}
        sandbox={WORKSPACE_EMBEDDED_FRAME_POLICY.sandbox}
        referrerPolicy={WORKSPACE_EMBEDDED_FRAME_POLICY.referrerPolicy}
        allow={WORKSPACE_EMBEDDED_FRAME_POLICY.iframeAllow}
        onLoad={() => setReady(true)}
        style={{
          width: '100%',
          flex: 1,
          height: '100%',
          minHeight: 0,
          border: 0,
          display: 'block',
          background: 'transparent'
        }}
      />
    </div>
  );
}

export function isAuthorizedFrameSrc(src: string): boolean {
  const value = src.trim();
  if (!value) return false;
  if (value.includes('?') || value.includes('#')) return false;
  if (value.startsWith('/')) {
    return (
      !value.startsWith('//') &&
      !value.includes('\\') &&
      !value.split('/').some((segment) => segment === '..' || segment === '.')
    );
  }
  return false;
}

export function assertSecureFrameSandbox(sandbox: string): boolean {
  const tokens = new Set(sandbox.trim().split(/\s+/).filter(Boolean));
  return !(tokens.has('allow-scripts') && tokens.has('allow-same-origin'));
}
