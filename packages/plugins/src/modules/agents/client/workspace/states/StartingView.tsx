import { Button } from '@keeco/components/basic';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ContentState } from '@keeco/components/basic';

interface Props {
  starting?: boolean;
  errorMessage?: string;
  onRetry?: () => void;
}

export default function StartingView({ starting = true, errorMessage, onRetry }: Props) {
  const { t } = useTranslation();
  return (
    <ContentState
      layout="fill"
      busy={starting && !errorMessage}
      tone={errorMessage ? 'error' : 'neutral'}
      title={t(
        errorMessage ? 'pages.clawStarting.failedTitle' : 'pages.clawStarting.startingTitle'
      )}
      description={errorMessage || t('pages.clawStarting.startingSubtitle')}
      actions={
        onRetry && (!starting || errorMessage) ? (
          <Button type="primary" icon={<RefreshCw size={14} />} onClick={onRetry}>
            {t('pages.clawStarting.retryButton')}
          </Button>
        ) : undefined
      }
    />
  );
}
