import { openTrustedOffice } from '../mobile-entries.js';
import { installMobileOfficeFacilities } from '../mobile-platform.js';
import type { MobileHost } from '../../../composition/slots/mobile.host.js';

export default {
  order: 10,
  value: {
    domain: 'documents',
    application: true,
    documentReader: {
      destination: '本机文档',
      accepts: (name) => /\.(docx|pptx|xlsx)$/iu.test(name),
      open(input) {
        installMobileOfficeFacilities(input.inspectImage);
        return openTrustedOffice(input);
      }
    },
    entry: (name) => name === 'office.read',
    transfer: (name) => name === 'office.read'
  } satisfies MobileHost
};
