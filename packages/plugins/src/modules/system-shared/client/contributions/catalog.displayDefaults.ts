import { systemApplications, systemCatalog } from '@keeco/plugins/composition/system-ui';
import type { CatalogDisplay } from '@keeco/shared/pluginUI/catalogDisplay';

// Keep each generated group in its manifest order, ahead of the next shelf position.
const value: Record<string, CatalogDisplay> = {};
systemApplications.forEach((key, index) => {
  value[key] = {
    shelf: 'keeco',
    order: 140 + index / systemApplications.length,
    sectionOverride: 'apps'
  };
});
systemCatalog.forEach((key, index) => {
  value[key] = { shelf: 'keeco', order: 410 + index / systemCatalog.length };
});

export default { value };
