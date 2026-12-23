import type { CatalogDetails } from '../../../composition/slots/catalog.details.js';
import {
  archivedLinkeeMemCatalogSupply,
  isShippedLinkeeMemDigest,
  previousLinkeeMemDigest,
  linkeeMemOffer
} from '../host/offer.js';
export default {
  order: 0,
  value: [
    {
      packageKey: linkeeMemOffer.agentPlugin.packageKey,
      shipped: isShippedLinkeeMemDigest,
      archive: archivedLinkeeMemCatalogSupply,
      displayText: (digest, text) =>
        digest === previousLinkeeMemDigest ? text.replace(/Lin[kK]eeMem/g, 'LinkeeMem') : text
    }
  ] satisfies CatalogDetails[]
};
