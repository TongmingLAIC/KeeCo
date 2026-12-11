import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostBundle } from '@keeco/plugins/composition';
import { describe, expect, it } from 'vitest';
import { KnowledgeSubscriptionHost } from '../packages/plugins/src/modules/knowledge-subscription/host/service.js';
import type { CdnStore } from '../packages/plugins/src/modules/knowledge-subscription/host/cdn-settings.js';

function createBundle(): HostBundle {
  const sourcesJson = JSON.stringify([{ name: 'Example', listing: 'https://news.example.org/ai' }]);
  const content = new TextEncoder().encode(sourcesJson);
  const fileDigest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
  const supplyDigest = `sha256:${createHash('sha256').update('bundle-v1').digest('hex')}`;
  return {
    supply: {
      digest: supplyDigest,
      files: [{ path: 'python/tech_news/sources.json', content, digest: fileDigest }]
    }
  } as unknown as HostBundle;
}

function createMemoryCdnStore(): CdnStore {
  return {
    async migrate() {},
    async query() {
      return { rows: [] };
    },
    async transaction() {},
    async coordinate<T>(_lock: string, task: () => Promise<T>) {
      return task();
    }
  } as unknown as CdnStore;
}

describe('KnowledgeSubscriptionHost', () => {
  it('populates admitted builtin networkHosts even when initialized without settingsStore', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-ks-host-'));
    try {
      const host = new KnowledgeSubscriptionHost(join(root, 'ks'));
      await host.initialize(createBundle());
      expect(host.networkHosts).toContain('news.example.org');
      expect(host.networkHosts).toContain('i.qbitai.com');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('rejects relative, UNC, double-slash, and multiline paths at hostPathPattern before stat()', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-ks-path-'));
    try {
      const host = new KnowledgeSubscriptionHost(
        join(root, 'ks'),
        undefined,
        createMemoryCdnStore()
      );
      await host.initialize(createBundle());

      const invalidPaths = [
        'relative/bin/ffmpeg',
        '../bin/ffmpeg',
        '\\\\evil-host\\share/ffmpeg',
        '//evil-host/share/ffmpeg',
        'C:\\tools\\ffmpeg\nmalicious',
        '0:/bin/ffmpeg'
      ];

      for (const badPath of invalidPaths) {
        await expect(
          host.applyHostSettings({ ffmpeg: badPath, ffprobe: '/usr/bin/ffprobe' })
        ).rejects.toThrow('请提供 ffmpeg 的绝对路径，或留空表示不启用。');
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
