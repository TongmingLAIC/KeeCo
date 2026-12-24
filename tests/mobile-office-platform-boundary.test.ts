import { expect, it } from 'vitest';
import { officeThemePackage, OFFICE_THEME_IDS } from '@keeco/office-kernel';
import { officePlatform, installOfficePlatform } from '../packages/office/src/platform.js';
import { builtinTemplateManifest } from '../packages/office/src/service.js';

it('uses the installed platform budget when reading a shipped template', () => {
  const original = officePlatform();
  try {
    installOfficePlatform({
      ...original,
      host: {
        ...original.host,
        sha256() {
          throw new Error('host-budget-guard');
        }
      }
    });
    expect(() => builtinTemplateManifest('pptx', officeThemePackage(OFFICE_THEME_IDS[0]!))).toThrow(
      'host-budget-guard'
    );
  } finally {
    installOfficePlatform(original);
  }
});
