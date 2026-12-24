import type {
  PublicNetwork,
  PublicNetworkProvider
} from '@keeco/plugins/composition/bindings/web.public-network';
import type { SkillFetchFailure } from '@keeco/plugins/composition/bindings/web.skill-hub';

export async function fetchPublicSkill(
  transport: PublicNetwork,
  classify: PublicNetworkProvider['classify'],
  failure: (code: SkillFetchFailure, message: string, cause?: unknown) => Error,
  tenantId: string,
  url: URL,
  limit: number
) {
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
          throw failure('hub_redirect_refused', 'Skill downloads require public HTTPS.');
      }
    });
    await response.revalidate();
    if (response.statusCode < 200 || response.statusCode >= 300)
      throw failure(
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
  } catch (cause) {
    const error = classify(cause);
    if (!error) throw cause;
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
    throw failure(code, error.message, cause);
  }
}
