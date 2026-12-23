import { fetchPublicSkill } from './public-skill-fetch.js';
import { aborted } from 'node:util';
import { createPublicHttpsTransport } from '@keeco/connections';
import { hostNetworkRoute, type HostNetworkResolver } from '@keeco/contracts';
import { defaultCommunity } from '@keeco/plugins/composition/libraries/community/client';
import { PublicSkillSource, SkillHubError } from '@keeco/skills';
import { WebSearchError, type SafeWebTransport } from '@keeco/websearch';

export function desktopCommunityProxy(resolve: HostNetworkResolver) {
  const { origin } = defaultCommunity;
  return {
    origin,
    async request(request: Request, maxResponseBytes: number) {
      if (new URL(request.url).origin !== origin) return null;
      request.signal.throwIfAborted();
      const selected = await Promise.race([resolve(request.url), aborted(request.signal, request)]);
      request.signal.throwIfAborted();
      const route = hostNetworkRoute.parse(selected);
      if (!route.proxyUrl) return null;
      const transport = createPublicHttpsTransport({
        systemProxy: { origins: [origin], resolve: async () => route },
        maxResponseBytes
      });
      return (await transport.prepare(request)).send(request);
    }
  };
}

/** Public packages use the deployment's normal DNS/proxy and SSRF rules. */
export function publicSkillSource(transport: SafeWebTransport, tenant: () => Promise<string>) {
  return new PublicSkillSource(async (url, limit) =>
    fetchPublicSkill(
      transport,
      (error) => (error instanceof WebSearchError ? error : undefined),
      (code, message, cause) => new SkillHubError(code, message, { cause }),
      await tenant(),
      url,
      limit
    )
  );
}
