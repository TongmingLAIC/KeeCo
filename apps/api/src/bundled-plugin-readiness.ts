import { messagingApplications } from '@keeco/plugins/composition/messaging-applications';
import {
  ChannelError,
  type ChannelCredentialsReader,
  type ChannelCredentialsView
} from '@keeco/channels';

/** Only the current tenant's unambiguous, locally configured channels may show as available. */
export async function unavailableBundledChannels(
  reader: ChannelCredentialsReader,
  tenantId: string
): Promise<ReadonlySet<string>> {
  const unavailable = new Set<string>();
  await Promise.all(
    messagingApplications.map(async (application) => {
      if (!application.requiredForAvailability) return;
      const provider = application.id;
      let view: ChannelCredentialsView | null;
      try {
        view = await reader.resolve(provider);
      } catch (error) {
        if (!(error instanceof ChannelError) || error.code !== 'channel_event_credentials')
          throw error;
        view = null;
      }
      if (!view || view.tenantId !== tenantId || !application.configured(view))
        application.catalogKeys.forEach((key) => unavailable.add(key));
    })
  );
  return unavailable;
}
