import { KeeCoLogo } from '@keeco/components/basic/KeeCoLogo';
import { interfaceCopy, useInterfaceLanguage } from '@keeco/shared/interfaceCopy';
import { Check, CircleAlert, Clock3 } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import './ConnectionsResultPage.css';

export default function ConnectionsResultPage() {
  useInterfaceLanguage();
  const [params] = useSearchParams();
  const state = params.get('state') ?? params.get('error') ?? '';
  const failed = params.has('error') || state === 'failed' || state === 'expired';
  const result = failed
    ? {
        tone: 'error',
        Icon: CircleAlert,
        title: interfaceCopy('连接未完成'),
        detail: interfaceCopy('请返回发起授权的插件重试。')
      }
    : state === 'connected'
      ? {
          tone: 'success',
          Icon: Check,
          title: interfaceCopy('已连接'),
          detail: interfaceCopy('请返回插件查看已授权的账号。')
        }
      : {
          tone: 'neutral',
          Icon: Clock3,
          title: interfaceCopy('授权结果尚未确认'),
          detail: interfaceCopy('请返回发起授权的插件查看进度。')
        };

  return (
    <main className="connections-result keeco-startup">
      <header>
        <KeeCoLogo width={32} height={32} />
        KeeCo
      </header>
      <section aria-labelledby="connections-result-title">
        <result.Icon data-tone={result.tone} size={64} aria-hidden />
        <h1 id="connections-result-title">{result.title}</h1>
        <p role="status">{result.detail}</p>
        <Link to="/settings/capabilities/plugins">{interfaceCopy('打开插件管理')}</Link>
      </section>
    </main>
  );
}
