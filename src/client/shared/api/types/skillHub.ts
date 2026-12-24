export interface SkillHubUpdate {
  skillId: string;
  sourceKey: string;
  remoteAssetId: string;
  installedVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  status: 'checked' | 'unavailable';
}

export interface SkillHubSourceView {
  key: string;
  origin: string;
  tokenSettingsUrl?: string | null;
}

export interface SkillHubInstalledRef {
  skillId: string;
  revisionId: string;
  version: string | null;
}

export interface SkillHubAssetTag {
  label: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
}

export interface SkillHubSearchItem {
  key?: string;
  i18n?: import('@keeco/contracts').AssetI18n;
  compatibility?: { operatingSystems?: string[]; clientTypes?: string[] };

  /** The backend-configured source this item was found through. */
  sourceKey: string;
  remoteAssetId: string;
  name: import('@keeco/contracts').AssetText;
  description: import('@keeco/contracts').AssetText;
  publishSource?: string;
  helpUrl?: string;
  contactName?: string;
  version?: string;
  /** ISO instant; upstream reports Beijing wall-clock. */
  lastModifiedAt: string | null;
  /** Upstream intent counter — never a local install count. */
  subscribeTimes: number;
  tags: SkillHubAssetTag[];
  installed: SkillHubInstalledRef | null;
}

export interface SkillHubSearchPage {
  sourceKey: string;
  page: number;
  rows: number;
  total: number;
  items: SkillHubSearchItem[];
  fetchedAt: string;
  /** Served from an expired cache after a fetch error — visible, not hidden. */
  stale: boolean;
}

export interface SkillHubVersionEntry {
  version: string;
  changelog?: string;
  i18n?: import('@keeco/contracts').AssetI18n | undefined;
  publishedAt: string | null;
  packageAvailable: boolean;
}

export interface SkillHubDetail {
  i18n?: import('@keeco/contracts').AssetI18n;
  compatibility?: { operatingSystems?: string[]; clientTypes?: string[] };

  sourceKey: string;
  remoteAssetId: string;
  key?: string;
  name: import('@keeco/contracts').AssetText;
  description: import('@keeco/contracts').AssetText;
  publishSource?: string;
  latestVersion?: string;
  author?: string;
  installs?: number;
  sourceUrl?: string;
  helpUrl?: string;
  contactName?: string;
  lastModifiedAt: string | null;
  versions: SkillHubVersionEntry[];
  fetchedAt: string;
  stale: boolean;
  installed: SkillHubInstalledRef | null;
}

export interface SkillHubFilesystem {
  sourceKey: string;
  remoteAssetId: string;
  version: string;
  entryPath: string;
  files: Array<{ path: string; bytes: number | null }>;
  /** Download capability summary only — the URL never reaches the browser. */
  download: { kind: 'url' | 'archive'; digest: string | null; bytes: number | null };
  fetchedAt: string;
  stale: boolean;
}

export interface SkillHubFilePreview {
  path: string;
  content: string | null;
  reason?: string;
}

export interface SkillHubAcquisitionFinding {
  code: string;
  message: string;
  severity: string;
  details?: Record<string, string | number>;
}

export interface SkillHubAcquisitionView {
  id: string;
  status: 'previewing' | 'previewed' | 'confirming' | 'installed' | 'linked' | 'failed';
  token?: string;
  sourceKey: string;
  remoteAssetId: string;
  publishSource?: string | null;
  requestedVersion: string | null;
  actualVersion: string | null;
  archiveDigest: string | null;
  manifestDigest: string | null;
  entryContentDigest: string | null;
  integrity: 'snapshot' | 'declared' | null;
  findings: SkillHubAcquisitionFinding[];
  failure: { code: string; message: string } | null;
  installable: boolean;
  localSkillId: string | null;
  localRevisionId: string | null;
  publicationDigest: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SkillHubAcquisitionPreview extends SkillHubAcquisitionView {
  entryHead: string | null;
  files: Array<{ path: string; kind: string; sizeBytes: number; digest: string }>;
  alreadyInstalled: SkillHubInstalledRef | null;
}

export interface SkillHubInstalledView {
  acquisitionId: string;
  skillName?: string;
  sourceKey: string;
  remoteAssetId: string;
  version: string | null;
  archiveDigest: string | null;
  skill: {
    id: string;
    key: string;
    name: string;
    description?: string;
    status: string;
    latestRevisionId?: string | null;
    i18n?: import('@keeco/contracts').AssetI18n;
  } | null;
  revisionId: string | null;
  revision: { id: string; status: 'ready' | 'needs_resolution'; revoked: boolean } | null;
  publicationDigest: string | null;
  installedAt: string;
}

export interface SkillHubUseFactView {
  id: string;
  principalUserId: string;
  sessionId: string | null;
  runId: string | null;
  skillId: string;
  revisionId: string | null;
  entryContentDigest: string | null;
  referenceDigests?: string[];
  useKind: 'discovered' | 'read' | 'applied';
  createdAt: string;
}

export interface SkillHubSearchInput {
  uninstalledOnly?: boolean;
  sourceKey: string;
  page?: number;
  rows?: number;
  queryInfo?: string;
  publishSource?: 'skillhub' | 'clawhub' | 'community' | 'linkee-kaiwu' | 'linkee-zhiyu' | 'linkee';
  assetTagIds?: string[];
}
