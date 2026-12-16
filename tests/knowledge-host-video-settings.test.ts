import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { KnowledgeSubscriptionError } from '../packages/plugins/src/modules/knowledge-subscription/host/plans.js';
import {
  KnowledgeSubscriptionHost,
  mergeHostConfiguration
} from '../packages/plugins/src/modules/knowledge-subscription/host/service.js';

// The FFmpeg paths are owned by the plugin page and take effect at once. The
// render path used to consult a snapshot taken at registration, so a path that
// was configured once and then cleared on the page still let a video run. The
// host now answers from the live settings and checks that the files exist.

/**
 * A host whose settings live in the given store, without materializing a
 * Bundle: the settings under test do not depend on it.
 */
function hostWith(store?: ConstructorParameters<typeof KnowledgeSubscriptionHost>[2]) {
  const host = new KnowledgeSubscriptionHost(
    join(tmpdir(), 'knowledge-subscription'),
    undefined,
    store
  );
  Object.assign(host, { preparedSettings: { configuration: {} } });
  return host;
}

let directory: string;
let ffmpeg: string;
let ffprobe: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'keeco-knowledge-host-settings-'));
  ffmpeg = join(directory, 'ffmpeg.exe');
  ffprobe = join(directory, 'ffprobe.exe');
  await writeFile(ffmpeg, '');
  await writeFile(ffprobe, '');
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const unavailableGuidance = '本机当前没有可用的 FFmpeg';

it('reports video unavailable while the paths are not configured', async () => {
  const host = hostWith();
  expect(await host.videoPaths()).toBeUndefined();
});

it('reports the saved paths when both files exist', async () => {
  const host = hostWith();
  Object.assign(host, {
    preparedSettings: { configuration: { ffmpeg, ffprobe } }
  });
  expect(await host.videoPaths()).toEqual({ ffmpeg, ffprobe });
});

it('reports video unavailable as soon as the page clears the paths, without a restart', async () => {
  // The regression: configured once, then removed on the page.
  const host = hostWith();
  Object.assign(host, {
    preparedSettings: { configuration: { ffmpeg, ffprobe } }
  });
  expect(await host.videoPaths()).toEqual({ ffmpeg, ffprobe });
  // What `applyHostSettings` does for an empty save.
  host.settings.configuration.ffmpeg = '';
  host.settings.configuration.ffprobe = '';
  expect(await host.videoPaths()).toBeUndefined();
});

it('reports video unavailable when a configured file was deleted after saving', async () => {
  const host = hostWith();
  Object.assign(host, {
    preparedSettings: { configuration: { ffmpeg, ffprobe } }
  });
  expect(await host.videoPaths()).toEqual({ ffmpeg, ffprobe });
  await rm(ffmpeg);
  expect(await host.videoPaths()).toBeUndefined();
});

it('rejects a path that points at a directory instead of an executable file', async () => {
  const host = hostWith();
  // `access()` alone would accept a directory; the check must require a file.
  const folder = join(directory, 'bin');
  await mkdir(folder);
  Object.assign(host, {
    preparedSettings: { configuration: { ffmpeg: folder, ffprobe } }
  });
  expect(await host.videoPaths()).toBeUndefined();
});

it('rejects a relative path even when the file exists', async () => {
  const host = hostWith();
  Object.assign(host, {
    preparedSettings: {
      configuration: { ffmpeg: 'ffmpeg.exe', ffprobe: 'ffprobe.exe' }
    }
  });
  expect(await host.videoPaths()).toBeUndefined();
});

it('refuses to save a path whose file does not exist, and keeps the previous configuration', async () => {
  const database = await SqliteDatabase.open(join(directory, 'settings.db'));
  try {
    const host = hostWith(database);
    await host['loadOperatorEditableSettings']();
    // A valid configuration first, so a refused save must not clobber it.
    await host.applyHostSettings({ ffmpeg, ffprobe, networkHosts: [] });
    expect(await host.videoPaths()).toEqual({ ffmpeg, ffprobe });

    const missing = join(directory, 'missing-ffmpeg.exe');
    await expect(
      host.applyHostSettings({ ffmpeg: missing, ffprobe, networkHosts: [] })
    ).rejects.toThrow(KnowledgeSubscriptionError);
    await expect(
      host.applyHostSettings({ ffmpeg: missing, ffprobe, networkHosts: [] })
    ).rejects.toThrow('ffmpeg 路径指向的文件不存在');
    // The refused save changed nothing, in memory or on disk.
    expect(await host.videoPaths()).toEqual({ ffmpeg, ffprobe });
    expect(host.hostSettingsView()).toMatchObject({ ffmpeg, ffprobe });

    const reloaded = hostWith(database);
    await reloaded['loadOperatorEditableSettings']();
    expect(await reloaded.videoPaths()).toEqual({ ffmpeg, ffprobe });
  } finally {
    await database.close();
  }
});

// ffmpeg and ffprobe are a pair. Only "ffmpeg without ffprobe" used to be
// refused, so a page with just an ffprobe path saved fine and then showed a
// configuration that could never render.
it('refuses to save one half of the pair, in either direction', async () => {
  const database = await SqliteDatabase.open(join(directory, 'settings.db'));
  try {
    const host = hostWith(database);
    await host['loadOperatorEditableSettings']();
    // A valid pair first, so refused saves must not clobber it.
    await host.applyHostSettings({ ffmpeg, ffprobe, networkHosts: [] });
    expect(await host.videoPaths()).toEqual({ ffmpeg, ffprobe });

    await expect(host.applyHostSettings({ ffmpeg, ffprobe: '', networkHosts: [] })).rejects.toThrow(
      '只填写了 ffmpeg'
    );
    await expect(host.applyHostSettings({ ffmpeg: '', ffprobe, networkHosts: [] })).rejects.toThrow(
      '只填写了 ffprobe'
    );
    // Whitespace is trimmed before the pair check, so it counts as empty.
    await expect(
      host.applyHostSettings({ ffmpeg: '  ', ffprobe, networkHosts: [] })
    ).rejects.toThrow('只填写了 ffprobe');
    // Both refused saves left the previous pair in place, in memory and on disk.
    expect(await host.videoPaths()).toEqual({ ffmpeg, ffprobe });
    expect(host.hostSettingsView()).toMatchObject({ ffmpeg, ffprobe });
    const reloaded = hostWith(database);
    await reloaded['loadOperatorEditableSettings']();
    expect(await reloaded.videoPaths()).toEqual({ ffmpeg, ffprobe });
  } finally {
    await database.close();
  }
});

it('never treats a lone path saved by an older build as a usable pair', async () => {
  // A row written before the pair check existed must not look like a working
  // configuration: one half alone still means video is unavailable.
  const database = await SqliteDatabase.open(join(directory, 'settings.db'));
  try {
    await hostWith(database)['loadOperatorEditableSettings']();
    await database.transaction([
      {
        sql: 'INSERT INTO knowledge_subscription_host_settings(key,value) VALUES(?,?)',
        params: ['ffprobe', ffprobe]
      }
    ]);
    const host = hostWith(database);
    await host['loadOperatorEditableSettings']();
    expect(host.hostSettingsView()).toMatchObject({ ffmpeg: '', ffprobe });
    expect(await host.videoPaths()).toBeUndefined();
  } finally {
    await database.close();
  }
});

it('saving empty paths disables video immediately and persists the cleared state', async () => {
  const database = await SqliteDatabase.open(join(directory, 'settings.db'));
  try {
    const host = hostWith(database);
    await host['loadOperatorEditableSettings']();
    await host.applyHostSettings({ ffmpeg, ffprobe, networkHosts: [] });
    expect(await host.videoPaths()).toEqual({ ffmpeg, ffprobe });

    await host.applyHostSettings({ ffmpeg: '', ffprobe: '', networkHosts: [] });
    expect(await host.videoPaths()).toBeUndefined();
    expect(host.hostSettingsView()).toMatchObject({ ffmpeg: '', ffprobe: '' });

    const reloaded = hostWith(database);
    await reloaded['loadOperatorEditableSettings']();
    expect(await reloaded.videoPaths()).toBeUndefined();
  } finally {
    await database.close();
  }
});

it('a file deleted after saving disables video again without touching the settings', async () => {
  const database = await SqliteDatabase.open(join(directory, 'settings.db'));
  try {
    const host = hostWith(database);
    await host['loadOperatorEditableSettings']();
    await host.applyHostSettings({ ffmpeg, ffprobe, networkHosts: [] });
    await rm(ffprobe);
    expect(await host.videoPaths()).toBeUndefined();
    // The saved path is still shown on the page, so the user can see what to fix.
    expect(host.hostSettingsView()).toMatchObject({ ffmpeg, ffprobe });
  } finally {
    await database.close();
  }
});

it('shares the user-facing guidance with the adapter', async () => {
  // The adapter's `videoFailureGuidance` is the single wording for this state.
  const { videoFailureGuidance } = await import(
    new URL(
      '../packages/plugins/src/modules/knowledge-subscription/engine/host-adapter.mjs',
      import.meta.url
    ).href
  );
  expect(videoFailureGuidance('knowledge_video_host_unavailable')).toContain(unavailableGuidance);
});

// The canvas a plan's video is drawn on. A plan that follows the host takes
// the host setting; one that chose for itself keeps its choice. A save that
// says nothing about it, as one that only moves the FFmpeg paths, keeps what
// was saved.
describe('video orientation', () => {
  const database = () => SqliteDatabase.open(join(directory, 'orientation.db'));

  it('is landscape until someone chooses portrait, and persists that choice', async () => {
    const db = await database();
    try {
      const host = hostWith(db);
      await host['loadOperatorEditableSettings']();
      expect(host.videoOrientation()).toBe('landscape');
      expect(host.hostSettingsView().videoOrientation).toBe('landscape');
      await host.applyHostSettings({ ffmpeg, ffprobe, videoOrientation: 'portrait' });
      expect(host.videoOrientation()).toBe('portrait');
      const reloaded = hostWith(db);
      await reloaded['loadOperatorEditableSettings']();
      expect(reloaded.videoOrientation()).toBe('portrait');
    } finally {
      await db.close();
    }
  });

  it('keeps the saved canvas when a save does not mention it', async () => {
    const db = await database();
    try {
      const host = hostWith(db);
      await host['loadOperatorEditableSettings']();
      await host.applyHostSettings({ ffmpeg, ffprobe, videoOrientation: 'portrait' });
      // A chat that only moves the paths sends no canvas.
      await host.applyHostSettings({ ffmpeg, ffprobe, networkHosts: [] });
      expect(host.videoOrientation()).toBe('portrait');
    } finally {
      await db.close();
    }
  });

  it('refuses a canvas that is not one of the two', async () => {
    const db = await database();
    try {
      const host = hostWith(db);
      await host['loadOperatorEditableSettings']();
      await expect(
        host.applyHostSettings({ ffmpeg, ffprobe, videoOrientation: 'square' })
      ).rejects.toThrow(KnowledgeSubscriptionError);
      expect(host.videoOrientation()).toBe('landscape');
    } finally {
      await db.close();
    }
  });

  it('resolves a plan: its own choice, else the host setting', async () => {
    const host = hostWith();
    expect(host.videoOrientationFor({ orientation: 'landscape' })).toBe('landscape');
    expect(host.videoOrientationFor({ orientation: 'portrait' })).toBe('portrait');
    expect(host.videoOrientationFor({ orientation: 'follow' })).toBe('landscape');
    // A plan saved before the field existed has none at all.
    expect(host.videoOrientationFor({})).toBe('landscape');
    Object.assign(host, {
      preparedSettings: { configuration: { videoOrientation: 'portrait' } }
    });
    expect(host.videoOrientationFor({ orientation: 'follow' })).toBe('portrait');
    expect(host.videoOrientationFor({ orientation: 'landscape' })).toBe('landscape');
  });
});

// When the assistant admits a CDN on the person's behalf, it names the custom
// source the CDN belongs to, so the page keeps showing "来自来源：…" instead of
// "手动添加". An attribution made earlier is never displaced by a later save.
it('keeps the source a refused CDN belongs to when it is admitted through chat', async () => {
  const database = await SqliteDatabase.open(join(directory, 'cdn.db'));
  try {
    const host = hostWith(database);
    await host['loadOperatorEditableSettings']();
    await host.applyHostSettings({
      ffmpeg,
      ffprobe,
      networkHosts: [{ host: 'images.ctfassets.net', sourceName: 'OpenAI' }, 'manual.example.org']
    });
    expect(host.hostSettingsView().cdnHosts).toEqual([
      { host: 'images.ctfassets.net', sourceName: 'OpenAI' },
      { host: 'manual.example.org', sourceName: null }
    ]);
    // A plain string for an already attributed host keeps the attribution.
    await host.applyHostSettings({
      ffmpeg,
      ffprobe,
      networkHosts: [
        'images.ctfassets.net',
        'manual.example.org',
        { host: 'cdn.other.net', sourceName: '其他' }
      ]
    });
    // The view lists hosts in name order.
    expect(host.hostSettingsView().cdnHosts).toEqual([
      { host: 'cdn.other.net', sourceName: '其他' },
      { host: 'images.ctfassets.net', sourceName: 'OpenAI' },
      { host: 'manual.example.org', sourceName: null }
    ]);
    // A host shared by two sources keeps its first attribution.
    await host.applyHostSettings({
      ffmpeg,
      ffprobe,
      networkHosts: [{ host: 'images.ctfassets.net', sourceName: '另一个来源' }]
    });
    expect(host.hostSettingsView().cdnHosts).toEqual([
      { host: 'images.ctfassets.net', sourceName: 'OpenAI' }
    ]);
    // A host that had none takes the one named now.
    await host.applyHostSettings({
      ffmpeg,
      ffprobe,
      networkHosts: [{ host: 'manual.example.org', sourceName: '期刊' }]
    });
    expect(host.hostSettingsView().cdnHosts).toEqual([
      { host: 'manual.example.org', sourceName: '期刊' }
    ]);
  } finally {
    await database.close();
  }
});

// The model timeout is fixed in code. It used to be a config.yaml setting with a
// 60000 default, so a removed file entry must leave the built-in 120000 in place
// and neither the file nor a stale saved row may change it.

/** The defaults `initialize` builds, as far as the timeout and overrides go. */
const defaults = () => ({ modelTimeoutMs: '120000', bundledInterpreter: 'pyodide' });

it('uses the built-in 120000 model timeout when config.yaml says nothing', () => {
  expect(mergeHostConfiguration(defaults(), {})).toMatchObject({ modelTimeoutMs: '120000' });
});

it('ignores a modelTimeoutMs entry left in config.yaml, in either direction', () => {
  // A file value cannot lower the timeout, and an empty one cannot remove it.
  for (const value of ['60000', '30000', '', '999999']) {
    const merged = mergeHostConfiguration(defaults(), { modelTimeoutMs: value });
    expect(merged.modelTimeoutMs).toBe('120000');
  }
});

it('still applies the operator overrides that remain configurable', () => {
  const merged = mergeHostConfiguration(defaults(), {
    python: '/usr/bin/python3',
    bundledInterpreter: ''
  });
  expect(merged).toMatchObject({ python: '/usr/bin/python3', modelTimeoutMs: '120000' });
  // An empty value removes a default, so a native Python setup drops the bundled one.
  expect(merged).not.toHaveProperty('bundledInterpreter');
});

it('ignores a modelTimeoutMs row left in the saved settings table', async () => {
  const database = await SqliteDatabase.open(join(directory, 'settings.db'));
  try {
    // The host creates the table itself (its migration text is checksummed, so
    // the test must not restate it). Load once to migrate, then add a row
    // written by an older build, when the key was still page-editable.
    await hostWith(database)['loadOperatorEditableSettings']();
    await database.transaction([
      {
        sql: 'INSERT INTO knowledge_subscription_host_settings(key,value) VALUES(?,?)',
        params: ['modelTimeoutMs', '60000']
      }
    ]);
    const host = hostWith(database);
    await host['loadOperatorEditableSettings']();
    // The stale row is not applied: the key is left exactly as the defaults made it.
    expect(host.settings.configuration).not.toHaveProperty('modelTimeoutMs');
  } finally {
    await database.close();
  }
});

it('does not present the fixed timeout as an editable host setting', async () => {
  const host = hostWith();
  expect(host.hostSettingsView()).not.toHaveProperty('modelTimeoutMs');
  // Saving the page never writes the key either.
  const database = await SqliteDatabase.open(join(directory, 'settings.db'));
  try {
    const editable = hostWith(database);
    await editable['loadOperatorEditableSettings']();
    await editable.applyHostSettings({ ffmpeg, ffprobe, networkHosts: [] });
    expect(editable.hostSettingsView()).not.toHaveProperty('modelTimeoutMs');
    const { rows } = await database.query(
      'SELECT key FROM knowledge_subscription_host_settings WHERE key=?',
      ['modelTimeoutMs']
    );
    expect(rows).toHaveLength(0);
  } finally {
    await database.close();
  }
});

it('keeps the fixed timeout within the limit the host capability enforces', () => {
  // `plugin-host-capabilities` only honours a timeout of at most 120000 and
  // otherwise drops it; the built-in value must stay inside that range.
  const timeout = Number(mergeHostConfiguration(defaults(), {}).modelTimeoutMs);
  expect(Number.isInteger(timeout) && timeout >= 1000 && timeout <= 120000).toBe(true);
});
