import { ContentState } from '@keeco/components/basic/ContentState';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { Link } from 'react-router-dom';

export function TemplateUnavailable() {
  return (
    <ContentState
      layout="fill"
      title={copy('模板库')}
      description={copy('请在电脑端打开模板库。')}
      actions={<Link to="/files?section=self">{copy('返回文件列表')}</Link>}
    />
  );
}
