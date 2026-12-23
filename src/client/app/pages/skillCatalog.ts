export interface SkillCatalogDetail {
  key: string;
  author?: string;
  version?: string;
  description?: string;
  sourceUrl?: string;
  sourceName?: string;
  checkedAt?: string;
  tags: string[];
  setup: string[];
  examples: Array<{ title: string; prompt: string; output: string }>;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && !!item.trim())
    : [];
}

/**
 * Hub-installed skill keys (`linkee.<sourceKey>.<remoteAssetId>`; the asset id
 * is a hub-minted UUID v7 — canonical pattern in packages/skills hub-contracts,
 * duplicated here because browser code cannot import backend workspaces).
 */
const HUB_SKILL_KEY_PATTERN =
  /^linkee\.[a-z][a-z0-9_.-]{0,63}\.[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Explicit source model binding a catalog asset to the local skill key:
 * - legacy market imports carry `oss.<catalog key>` locally;
 * - hub installs use `linkee.<sourceKey>.<remoteAssetId>` while the catalog
 *   keeps its own upstream key — the binding there is structural (bytes are
 *   read through this revision's content-addressed manifest), and the
 *   upstream key is displayed as-is, never rewritten into a local identity;
 * - tenant-native skills may simply author the catalog key to match.
 */
function catalogMatchesSkill(bodyKey: string, skillKey: string | undefined): boolean {
  if (!skillKey) return false;
  if (bodyKey === skillKey) return true;
  if (skillKey === `oss.${bodyKey}`) return true;
  return HUB_SKILL_KEY_PATTERN.test(skillKey);
}

// Catalog metadata is a versioned reference asset, never executable markup.
export function parseSkillCatalog(value: unknown, skillKey?: string): SkillCatalogDetail | null {
  let body: unknown = value;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return null;
    }
  }
  if (!record(body)) return null;
  const bodyKey = text(body.key);
  if (!bodyKey || !catalogMatchesSkill(bodyKey, skillKey)) return null;
  let sourceUrl: string | undefined;
  try {
    const url = new URL(text(body.sourceUrl) ?? '');
    if (url.protocol === 'https:' && !url.username && !url.password) sourceUrl = url.href;
  } catch {
    // Invalid source links are omitted; the skill content remains readable.
  }
  return {
    key: String(body.key),
    author: text(body.author),
    version: text(body.version),
    description: text(body.description),
    sourceUrl,
    sourceName: text(body.sourceName),
    checkedAt: text(body.checkedAt),
    tags: strings(body.tags),
    setup: strings(body.setup),
    examples: Array.isArray(body.examples)
      ? body.examples.flatMap((item) =>
          record(item) && text(item.title) && text(item.prompt) && text(item.output)
            ? [
                {
                  title: String(item.title),
                  prompt: String(item.prompt),
                  output: String(item.output)
                }
              ]
            : []
        )
      : []
  };
}
