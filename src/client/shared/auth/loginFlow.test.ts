import { beforeEach, describe, expect, it } from 'vitest';
import { ApiError } from '../api';
import { setClientApp } from '../api/clientApp';
import {
  clearLoginContexts,
  clearLoginTransitionState,
  currentLoginSurface,
  feishuTenantKeyFromLoginError,
  loginActivationCandidates,
  loginCandidateKey,
  preferredLoginCandidate,
  loginLandingPath,
  safeLoginReturnPath,
  loginSurfaceFromPath,
  loginIntentPath,
  readLoginContexts,
  readLoginTransitionState,
  readRememberedEmail,
  setLoginTransitionState,
  storeLoginContexts,
  syncRememberedEmail,
  unauthenticatedLoginRedirect
} from './loginFlow';

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  setClientApp('app');
  clearLoginTransitionState();
});

describe('feishuTenantKeyFromLoginError', () => {
  it('extracts the organization identifier from an admission error', () => {
    const error = new ApiError(403, 'Bind Tenant Key: cli_test-tenant_1', {
      code: 'E100015'
    });

    expect(feishuTenantKeyFromLoginError(error)).toBe('cli_test-tenant_1');
  });
});

describe('loginActivationCandidates', () => {
  it('returns every candidate so login is not filtered by the current entry', () => {
    const candidates = [
      {
        tenantId: '',
        tenantName: '平台管理',
        role: 'system_admin',
        surface: 'platform' as const
      },
      {
        tenantId: 'tenant-a',
        tenantName: 'Tenant A',
        role: 'member',
        surface: 'app' as const
      }
    ];

    setClientApp('app');
    expect(loginActivationCandidates({ requiresSelection: true, candidates })).toEqual(candidates);
    setClientApp('admin');
    expect(loginActivationCandidates({ requiresSelection: true, candidates })).toEqual(candidates);
  });

  it('activates the app home context instead of asking the user to pick', () => {
    expect(
      preferredLoginCandidate([
        {
          tenantId: '',
          tenantName: '平台管理',
          role: 'system_admin',
          surface: 'platform'
        },
        {
          tenantId: 'tenant-a',
          tenantName: 'Tenant A',
          role: 'member',
          surface: 'app'
        }
      ])
    ).toMatchObject({ surface: 'app', tenantId: 'tenant-a' });
  });
});

describe('login landing contract', () => {
  it('restores the original application route, query and anchor after login', () => {
    expect(loginLandingPath([], '/market?manage=store#permissions')).toBe(
      '/market?manage=store#permissions'
    );
    expect(loginLandingPath(['system_admin'], '/projects')).toBe('/projects');
    expect(safeLoginReturnPath('/market?manage=store&login=1')).toBe('/market?manage=store');
  });

  it.each([
    'https://outside.test',
    '//outside.test',
    '/\\outside.test',
    '/%2foutside.test',
    '/%5coutside.test',
    '/\n/evil.test',
    '/auth/callback?code=secret',
    '/login/continue',
    '/api/v1/auth/logout',
    '/%61uth/processing',
    '/market/../login',
    '/%xx'
  ])('rejects an unsafe or authentication destination %s', (destination) => {
    expect(loginLandingPath([], destination)).toBe('/');
  });

  it.each([
    [['system_admin'], '/'],
    [['platform_auditor'], '/'],
    [['tenant_admin'], '/'],
    [['model_admin'], '/'],
    [['member'], '/'],
    [[], '/']
  ] as const)('lands roles %j on the employee home', (roles, expected) => {
    expect(loginLandingPath([...roles])).toBe(expected);
  });

  it('keeps a high-privilege identity on the employee home after login', () => {
    expect(loginLandingPath(['member', 'tenant_admin', 'system_admin'])).toBe('/');
  });

  it.each([
    ['/center', 'platform'],
    ['/center/audit', 'platform'],
    ['/tenant', 'admin'],
    ['/tenant/users', 'admin'],
    ['/aaas', 'app'],
    ['/market/agents', 'app']
  ] as const)('recognizes %s as the %s surface', (pathname, expected) => {
    expect(loginSurfaceFromPath(pathname)).toBe(expected);
  });

  it('uses the direct browser route from the unified router', () => {
    expect(currentLoginSurface('/tenant/tenant-a', '/tenant/tenant-a')).toBe('admin');
    expect(currentLoginSurface('/center', '/center')).toBe('platform');
  });
});

describe('unauthenticated login redirect', () => {
  it('reopens sign-in on the original page after a failed login', () => {
    expect(loginIntentPath('/files?folder=abc&login=1#recent')).toBe(
      '/files?folder=abc&login=1#recent'
    );
    expect(loginIntentPath('//example.test')).toBe('/?login=1');
    expect(loginIntentPath('/login/continue')).toBe('/?login=1');
  });

  it('opens the employee home login dialog instead of a standalone login page', () => {
    setClientApp('app');
    expect(loginIntentPath()).toBe('/?login=1');
    expect(unauthenticatedLoginRedirect()).toEqual({ external: false, to: '/?login=1' });
  });

  it('leaves the admin and platform consoles for the unified /login entry', () => {
    setClientApp('admin');
    expect(unauthenticatedLoginRedirect()).toEqual({ external: true, to: '/login' });
    setClientApp('platform');
    expect(unauthenticatedLoginRedirect()).toEqual({ external: true, to: '/login' });
  });
});

describe('available login contexts', () => {
  const candidates = [
    {
      tenantId: '',
      tenantName: '平台管理',
      role: 'system_admin',
      surface: 'platform' as const
    },
    {
      tenantId: 'tenant-a',
      tenantName: 'Tenant A',
      role: 'tenant_admin',
      surface: 'admin' as const
    },
    {
      tenantId: 'tenant-a',
      tenantName: 'Tenant A',
      role: 'member',
      surface: 'app' as const
    }
  ];

  it('shares login contexts across consoles', () => {
    setClientApp('app');
    storeLoginContexts(candidates);

    setClientApp('admin');
    expect(readLoginContexts()).toEqual(candidates);
    setClientApp('platform');
    expect(readLoginContexts()).toEqual(candidates);

    clearLoginContexts();
    expect(readLoginContexts()).toEqual([]);
  });

  it('uses both surface and tenant in a stable candidate key', () => {
    expect(loginCandidateKey(candidates[0])).toBe('platform:platform');
    expect(loginCandidateKey(candidates[1])).toBe('admin:tenant-a');
  });

  it('ignores malformed storage content', () => {
    window.sessionStorage.setItem('tlaic.loginContexts', '{broken');

    expect(readLoginContexts()).toEqual([]);
  });
});

describe('shared login state', () => {
  it('remembers one email for the unified login entry', () => {
    setClientApp('app');
    syncRememberedEmail('employee@example.com', true);
    setClientApp('admin');
    expect(readRememberedEmail()).toBe('employee@example.com');
    syncRememberedEmail('admin@example.com', true);
    setClientApp('app');
    expect(readRememberedEmail()).toBe('admin@example.com');
  });

  it('keeps a single pending transition for the unified login', () => {
    setClientApp('app');
    setLoginTransitionState({
      mode: 'password',
      tenantId: 'tenant-a',
      email: 'employee@example.com',
      surface: 'app'
    });
    setClientApp('admin');
    expect(readLoginTransitionState()).toMatchObject({ email: 'employee@example.com' });
    setLoginTransitionState({
      mode: 'password',
      tenantId: 'tenant-b',
      email: 'admin@example.com',
      surface: 'admin'
    });
    setClientApp('app');
    expect(readLoginTransitionState()).toMatchObject({ email: 'admin@example.com' });
  });
});
