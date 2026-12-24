import { Download, FileText } from 'lucide-react';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import type { TimelinePresentation } from '@keeco/shared/pluginUI/timelinePresentation';
import { KnowledgeDelivery } from './KnowledgeDelivery';

export const knowledgeTimeline = {
  publication({ document, localDelivery, media }) {
    if (
      !localDelivery ||
      document.kind !== 'brief' ||
      media?.packageKey !== 'knowledge-subscription' ||
      media.operation !== 'knowledge.brief' ||
      media.partial !== false ||
      media.mediaType !== 'text/markdown' ||
      !media.installationId ||
      !media.evidenceId
    )
      return;
    const delivery = {
      ...localDelivery,
      installationId: media.installationId,
      planId: media.subscriptionPlanId,
      artifactId: media.artifactId
    };
    const evidenceId = media.evidenceId;
    return ({ title, layout, AttachmentDownload, ...slots }) => (
      <section
        className="sess-message-bubble sess-delivery sess-pub"
        data-layout={layout}
        aria-label={title}
        data-subscription
      >
        <KnowledgeDelivery
          delivery={delivery}
          document={document}
          {...slots}
          downloads={
            <>
              {media.fileName && (
                <AttachmentDownload id={media.artifactId} name={media.fileName}>
                  <Download size={16} aria-hidden />
                  {copy('下载简报')}
                </AttachmentDownload>
              )}
              <AttachmentDownload id={evidenceId}>
                <FileText size={16} aria-hidden />
                {copy('来源证据')}
              </AttachmentDownload>
            </>
          }
        />
      </section>
    );
  }
} satisfies TimelinePresentation;
