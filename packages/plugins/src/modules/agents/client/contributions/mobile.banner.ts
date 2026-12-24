import type { MobileBanner } from '@keeco/shared/pluginUI/mobileTools';
import { useAgentCatalog } from '../hooks/catalog';
import { useUserDefaultModel } from '@keeco/shared/hooks/useUserDefaultModel';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { applicationCatalog } from '@keeco/shared/applications/catalog';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import sparkles from '@keeco/shared/assets/mobile/capabilities/catalog/sparkles.svg';

function useContent() {
  const agents = useAgentCatalog(undefined, { retry: false });
  const native = hostCapability('mobileRuntime');
  const defaults = useUserDefaultModel({ enabled: native });
  const available = agents.isSuccess
    ? agents.data.filter((item) =>
        native
          ? item.executionAvailable && defaults.isSuccess && defaults.data.available
          : (item.tenantStatus ?? item.status) === 'enabled'
      )
    : [];
  const count = available.length;
  return {
    to: applicationCatalog.agents.href,
    title: count ? copy('{{count}} 个智能体可用', { count }) : copy('智能体中心'),
    meta: native ? copy('本机') : '',
    description: !count
      ? copy('让助手接手重复工作')
      : native
        ? copy('整理周报、起草公告、核对资料')
        : available
            .slice(0, 3)
            .map((item) => item.name)
            .join(' · ')
  };
}

export default { value: { section: 'agents', icon: sparkles, useContent } satisfies MobileBanner };
