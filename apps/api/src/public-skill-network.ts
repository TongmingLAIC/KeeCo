import { PublicSkillSource, SkillHubError } from '@keeco/plugins/skills';
import { WebSearchError, type SafeWebTransport } from '@keeco/websearch';

/** Public packages use the deployment's normal DNS/proxy and SSRF rules. */
export function publicSkillSource(transport: SafeWebTransport, tenant: () => Promise<string>) {
  return new PublicSkillSource(async (url, limit) => {
    const tenantId = await tenant();
    try {
      const response = await transport.request({
        url: url.href,
        tenantId,
        limit,
        purpose: 'fetch',
        allowTruncation: false,
        signal: AbortSignal.timeout(30000),
        policy: async () => ({ internetBlacklist: [], internalWhitelist: [] }),
        authorizeUrl: (hop) => {
          const target = new URL(hop);
          if (target.protocol !== 'https:' || target.port || target.username || target.password)
            throw new SkillHubError(
              'hub_redirect_refused',
              'Skill downloads require public HTTPS.'
            );
        }
      });
      await response.revalidate();
      if (response.statusCode < 200 || response.statusCode >= 300)
        throw new SkillHubError(
          response.statusCode === 404
            ? 'hub_not_found'
            : response.statusCode === 429
              ? 'hub_rate_limited'
              : response.statusCode === 403
                ? 'hub_forbidden'
                : 'hub_http_error',
          `Skill source returned HTTP ${response.statusCode}.`
        );
      return response.body;
    } catch (error) {
      if (!(error instanceof WebSearchError)) throw error;
      const code =
        error.reason === 'response_too_large'
          ? 'hub_package_too_large'
          : error.reason === 'dns_unavailable'
            ? 'hub_unreachable'
            : error.code === 'policy_denied'
              ? 'hub_forbidden'
              : error.code === 'deadline_exceeded'
                ? 'hub_timeout'
                : 'hub_unreachable';
      throw new SkillHubError(code, error.message, { cause: error });
    }
  });
}
