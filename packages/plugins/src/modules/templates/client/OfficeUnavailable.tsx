import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { Link } from 'react-router-dom';

export function OfficeUnavailable() {
  return (
    <ContentState
      layout="fill"
      title={copy('模板库')}
      description={copy('启用 KeeCo Office 后可打开模板库。')}
      actions={
        <Link to="/market/plugins?plugin=%40keeco%2Fplugins%2Fdocuments">{copy('插件管理')}</Link>
      }
    />
  );
}
