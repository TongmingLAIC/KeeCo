import { Button } from '@keeco/components/basic';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ContentState } from '@keeco/components/basic';

interface Props {
  degraded?: boolean;
  failureCode?: string;
}

const launchUnwiredCode = 'agent_installation_launch_unwired';

export default function FailedView({ degraded, failureCode }: Props) {
  const { t } = useTranslation();
  const unwired = failureCode === launchUnwiredCode;
  const title = unwired
    ? 'pages.clawFailed.launchUnwiredTitle'
    : degraded
      ? 'pages.clawFailed.degradedTitle'
      : 'pages.clawFailed.unavailableTitle';
  const description = unwired
    ? 'pages.clawFailed.launchUnwiredSubtitle'
    : degraded
      ? 'pages.clawFailed.degradedSubtitle'
      : 'pages.clawFailed.unavailableSubtitle';
  return (
    <ContentState
      layout="fill"
      tone="warning"
      title={t(title)}
      description={t(description)}
      actions={
        !unwired && (
          <Button
            type="primary"
            icon={<RefreshCw size={14} />}
            onClick={() => window.location.reload()}
          >
            {t('pages.clawFailed.refreshButton')}
          </Button>
        )
      }
    />
  );
}
