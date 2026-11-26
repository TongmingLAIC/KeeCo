import { describe, expect, it } from 'vitest';
import {
  REPOSITORY_PROVIDER_IDS,
  isRepositoryProvider,
  officialAuthorizeUrl,
  repositoryProviderDescriptor,
  repositoryProviderName
} from './repositoryProviders';

describe('isRepositoryProvider', () => {
  it('accepts exactly the repository hosting providers', () => {
    expect(REPOSITORY_PROVIDER_IDS).toEqual(['github', 'gitee']);
    expect(isRepositoryProvider('github')).toBe(true);
    expect(isRepositoryProvider('gitee')).toBe(true);
  });

  it('rejects every other connector id', () => {
    for (const other of ['http-request', 'feishu', 'tencent-meeting', '', 'GitHub', 'GITHUB'])
      expect(isRepositoryProvider(other), other).toBe(false);
  });

  it('uses valid provider IDs while allowing other registered providers in the contract', async () => {
    const { repositoryProviderSchema } = await import('@keeco/contracts');
    for (const id of REPOSITORY_PROVIDER_IDS)
      expect(repositoryProviderSchema.safeParse(id).success).toBe(true);
    expect(repositoryProviderSchema.safeParse('custom-provider').success).toBe(true);
    expect(isRepositoryProvider('custom-provider')).toBe(false);
  });
});

describe('repositoryProviderName', () => {
  it('returns the brand name verbatim, never a translated string', () => {
    expect(repositoryProviderName('github')).toBe('GitHub');
    expect(repositoryProviderName('gitee')).toBe('Gitee');
  });
});

describe('repositoryProviderDescriptor', () => {
  it('pins the official consent origin and authorize path for each provider', () => {
    // These must stay in sync with the backend provider definitions
    // (packages/plugins/src/modules/connectors/{github,gitee}/provider.ts).
    expect(repositoryProviderDescriptor('github')).toMatchObject({
      consentOrigin: 'https://github.com',
      authorizePath: '/login/oauth/authorize'
    });
    expect(repositoryProviderDescriptor('gitee')).toMatchObject({
      consentOrigin: 'https://gitee.com',
      authorizePath: '/oauth/authorize'
    });
  });

  it('supplies a non-empty scope summary and token hint for each provider', () => {
    for (const id of REPOSITORY_PROVIDER_IDS) {
      const descriptor = repositoryProviderDescriptor(id);
      expect(descriptor.scopeSummary.trim(), id).not.toBe('');
      expect(descriptor.tokenHint.trim(), id).not.toBe('');
    }
  });
});

describe('officialAuthorizeUrl', () => {
  it('accepts the official endpoint and returns the normalised href', () => {
    expect(
      officialAuthorizeUrl('github', 'https://github.com/login/oauth/authorize?state=abc')
    ).toBe('https://github.com/login/oauth/authorize?state=abc');
    expect(officialAuthorizeUrl('gitee', 'https://gitee.com/oauth/authorize?state=abc')).toBe(
      'https://gitee.com/oauth/authorize?state=abc'
    );
  });

  it('rejects a foreign origin even when the path matches', () => {
    expect(officialAuthorizeUrl('github', 'https://evil.example/login/oauth/authorize')).toBe(
      undefined
    );
    expect(
      officialAuthorizeUrl('github', 'https://github.com.evil.example/login/oauth/authorize')
    ).toBeUndefined();
    // http downgrade is a different origin.
    expect(
      officialAuthorizeUrl('github', 'http://github.com/login/oauth/authorize')
    ).toBeUndefined();
  });

  it("rejects the other provider's endpoint", () => {
    expect(officialAuthorizeUrl('github', 'https://gitee.com/oauth/authorize')).toBeUndefined();
    expect(
      officialAuthorizeUrl('gitee', 'https://github.com/login/oauth/authorize')
    ).toBeUndefined();
  });

  it('rejects a different path on the official origin', () => {
    expect(officialAuthorizeUrl('github', 'https://github.com/login/oauth/authorize/../evil')).toBe(
      undefined
    );
    expect(officialAuthorizeUrl('gitee', 'https://gitee.com/api/v5/user')).toBeUndefined();
  });

  it('rejects userinfo and fragment, which can disguise the visible target', () => {
    expect(
      officialAuthorizeUrl('github', 'https://user:pass@github.com/login/oauth/authorize')
    ).toBeUndefined();
    expect(officialAuthorizeUrl('github', 'https://github.com/login/oauth/authorize#frag')).toBe(
      undefined
    );
  });

  it('returns undefined for missing or unparseable input', () => {
    expect(officialAuthorizeUrl('github', undefined)).toBeUndefined();
    expect(officialAuthorizeUrl('github', '')).toBeUndefined();
    expect(officialAuthorizeUrl('github', 'not a url')).toBeUndefined();
  });
});
