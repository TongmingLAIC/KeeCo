import type { CatalogDetailProvider } from '@keeco/shared/pluginUI/catalogDetail';
import { interfaceCopy as copy } from '@keeco/shared/interfaceCopy';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { Button } from '@keeco/components/basic';
import { useId } from 'react';
import { hostCapability } from '@keeco/shared/host/hostCapabilities';
import { useHref, useLinkClickHandler, useLocation } from 'react-router-dom';
import './OfficeCatalogTemplates.css';

function TemplateLibrary({ href, active }: { href: string; active: boolean }) {
  const headingId = useId();
  const location = useLocation();
  const to = useHref(href);
  const openLibrary = useLinkClickHandler(href, {
    state: { officePluginReturn: location.pathname + location.search }
  });
  if (hostCapability('mobileRuntime'))
    return <p className="office-catalog-template-message">{copy('请在电脑端打开模板库。')}</p>;
  return (
    <section className="office-catalog-templates" aria-labelledby={headingId}>
      <header className="office-catalog-templates-header">
        <h2 id={headingId}>{copy('模板库')}</h2>
        {active && (
          <Button href={to} onClick={openLibrary} variant="outlined">
            {copy('打开模板库')}
          </Button>
        )}
      </header>
      {active ? (
        <PluginSurface slot="plugin.detail" id="office-template-preview" />
      ) : (
        <p className="office-catalog-template-message">
          {copy('启用 KeeCo-Office 后可打开模板库。')}
        </p>
      )}
    </section>
  );
}
export const officeCatalogDetail: CatalogDetailProvider = ({ pkg, active }) => {
  const templateLibrary = pkg.contents?.templateLibrary;
  if ((pkg.hostKey ?? pkg.builtin) !== 'documents' || !templateLibrary) return;
  return {
    leadingSections: [
      {
        key: 'templates',
        children: <TemplateLibrary href={templateLibrary} active={active} />
      }
    ]
  };
};
