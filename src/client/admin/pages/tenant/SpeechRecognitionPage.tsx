import { ContentState } from '@keeco/components/basic';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useCan } from '@keeco/shared/auth';
import { ManagementToolbarContext } from '@keeco/shared/auth/ManagementScopeContext';
import { ProPageContainer } from '@keeco/components/advanced';
import { PageHeader } from '@keeco/components/advanced/PageSkeletons';
import { useContext } from 'react';
import { useActiveTenantScope } from '@keeco/shared/api/tenantScope';
import { useMobileForm } from '@keeco/shared/hooks/useMobileForm';
import { EnterpriseSpeechModel } from '../settings/EnterpriseSpeechModel';
import { AsrPanel } from '../settings/AsrPanel';
import '../settings/SettingsPage.css';

/** 语音识别：租户级 ASR 供应商与密钥配置。 */
export default function SpeechRecognitionPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const compact = useMobileForm();
  const tenantId = useActiveTenantScope();
  const canManage = useCan('model.manage');
  const toolbar = useContext(ManagementToolbarContext);
  const tenantName = toolbar?.name || '';

  return (
    <ProPageContainer surface="admin" className="speech-recognition-page">
      <div className="speech-recognition-body">
        <PageHeader
          title="语音识别"
          description="配置企业流式语音识别服务，并指定成员录音使用的模型。"
          back={compact ? { label: '返回', onBack: () => navigate(-1) } : undefined}
        />
        {!tenantId && <ContentState title={t('settings.tenantScopeRequired')} />}
        {tenantId && (
          <div className="speech-recognition-body" key={tenantId}>
            <AsrPanel tenantId={tenantId} canManage={canManage} tenantName={tenantName} />
            <EnterpriseSpeechModel tenantId={tenantId} canManage={canManage} />
          </div>
        )}
      </div>
    </ProPageContainer>
  );
}
