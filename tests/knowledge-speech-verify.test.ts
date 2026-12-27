import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteDatabase } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initializeCdnSettings } from '../packages/plugins/src/modules/knowledge-subscription/host/cdn-settings.js';
import { KnowledgeSubscriptionPlans } from '../packages/plugins/src/modules/knowledge-subscription/host/plans.js';
import type { LocalPluginAdmission } from '../packages/plugin-platform/src/composition/local-authority-contracts.js';

// A narration is proven per model and voice. What a person already used before
// verification existed stays usable, a changed voice or model needs a new proof,
// and a proven pair stays proven when the person switches away and back.

const modelA = '0196a000-0000-7000-8000-00000000000a';
const modelB = '0196a000-0000-7000-8000-00000000000b';
const signal = () => new AbortController().signal;
/** What the assertions care about in a voice list: its voices and whether each is proven. */
const voiceList = (voices: { voice: string; verified: boolean }[]) =>
  voices.map(({ voice, verified }) => ({ voice, verified }));
type Narration = NonNullable<Awaited<ReturnType<KnowledgeSubscriptionPlans['speechPrefs']>>>;
type SavedVoice = NonNullable<Awaited<ReturnType<KnowledgeSubscriptionPlans['saveSpeechPrefs']>>>;
/** A gateway narration always lists the model's saved voices; macOS speech has none. */
type GatewayNarration = Omit<Narration, 'voices'> & {
  voices: NonNullable<Narration['voices']>;
};
/** The narration of someone who saved a gateway model, which always lists its voices. */
const savedNarration = async (
  plans: KnowledgeSubscriptionPlans,
  who = actor
): Promise<GatewayNarration> => {
  const prefs = await plans.speechPrefs(who);
  if (!prefs || !prefs.voices) throw new Error('no gateway narration was saved');
  return { ...prefs, voices: prefs.voices };
};
/** The narration of someone who saved any provider's; only absent before the first save. */
const narration = async (plans: KnowledgeSubscriptionPlans, who = actor): Promise<Narration> => {
  const prefs = await plans.speechPrefs(who);
  if (!prefs) throw new Error('no narration was saved');
  return prefs;
};
/** What saving a gateway voice answers; macOS speech answers without a message. */
const gatewayAnswer = (result: SavedVoice) => {
  if (!('modelName' in result)) throw new Error('not a gateway answer');
  return result;
};

let folder: string;
let database: SqliteDatabase;
const actor = { ownerId: newEntityId(), tenantId: newEntityId(), userId: newEntityId() };
const other = { ...actor, ownerId: newEntityId() };

/** An owner's saved narration as it stood before verification existed (schema v2). */
async function legacyPrefs(ownerId: string, modelId: string, voice: string) {
  await database.migrate('knowledge-subscription-speech-prefs', 1, [
    {
      sql: `CREATE TABLE knowledge_subscription_speech_prefs (
        owner_id TEXT PRIMARY KEY, provider TEXT NOT NULL, model_id TEXT NOT NULL, voice TEXT NOT NULL
      )`
    }
  ]);
  await database.migrate('knowledge-subscription-speech-prefs', 2, [
    {
      sql: `CREATE TABLE knowledge_subscription_speech_voices (
        owner_id TEXT NOT NULL, provider TEXT NOT NULL, model_id TEXT NOT NULL, voice TEXT NOT NULL,
        PRIMARY KEY (owner_id, provider, model_id)
      )`
    }
  ]);
  await database.query(
    'INSERT INTO knowledge_subscription_speech_prefs(owner_id,provider,model_id,voice) VALUES(?,?,?,?)',
    [ownerId, 'gateway-tts', modelId, voice]
  );
}

function plansWith(
  synthesize: KnowledgeSubscriptionPlans['verifyNarration'] | null = async () => ({ ok: true })
) {
  const admission: LocalPluginAdmission = {
    resolve: async () => ({}) as NonNullable<Awaited<ReturnType<LocalPluginAdmission['resolve']>>>,
    assert: async () => {},
    withCommit: async (_actor, _binding, task) => task()
  };
  const plans = new KnowledgeSubscriptionPlans(
    database,
    { configuration: {} },
    admission,
    async (listing) => ({
      listing,
      articles: [{ title: 'Example', url: new URL('/story', listing).href }]
    }),
    async () => {}
  );
  plans.videoAvailable = async () => true;
  plans.ttsModelIds = async () => [modelA, modelB];
  plans.ttsModels = async () => [
    { modelId: modelA, name: 'qwen-tts-flash' },
    { modelId: modelB, name: 'glm-voice' }
  ];
  if (synthesize) plans.verifyNarration = synthesize;
  return plans;
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'keeco-knowledge-speech-verify-'));
  database = await SqliteDatabase.open(join(folder, 'plans.db'));
  // The host assembly creates these before the plan store; its migrations expect them.
  await database.migrate('knowledge-subscription-host-settings', 1, [
    {
      sql: `CREATE TABLE knowledge_subscription_host_settings (
        key TEXT PRIMARY KEY, value TEXT NOT NULL
      )`
    }
  ]);
  await initializeCdnSettings(database);
});
afterEach(async () => {
  await database.close();
  await rm(folder, { recursive: true, force: true });
});

it('keeps the narration a person already used usable after the upgrade', async () => {
  await legacyPrefs(actor.ownerId, modelA, 'Cherry');
  const plans = plansWith();
  await plans.initialize();
  expect(await plans.narrationVerified(actor.ownerId, 'gateway-tts', modelA, 'Cherry')).toBe(true);
  // Nothing else is proven: not another voice, not another owner.
  expect(await plans.narrationVerified(actor.ownerId, 'gateway-tts', modelA, 'Nova')).toBe(false);
  expect(await plans.narrationVerified(other.ownerId, 'gateway-tts', modelA, 'Cherry')).toBe(false);
});

it('needs a new proof after the voice changes, and proves it with the chosen pair', async () => {
  const synthesize = vi.fn(async () => ({ ok: true as const }));
  const plans = plansWith(synthesize);
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  // A voice can be saved before it is proven; it is listed, marked unproven.
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([
    { voice: 'Cherry', verified: false }
  ]);
  expect((await savedNarration(plans)).verified).toBe(false);

  await plans.verifySpeechPrefs(actor, { modelId: modelA, voice: 'Cherry' }, signal());
  expect(synthesize).toHaveBeenCalledWith(actor, modelA, 'Cherry', expect.any(AbortSignal));
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([
    { voice: 'Cherry', verified: true }
  ]);
  expect((await savedNarration(plans)).verified).toBe(true);

  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Nova' });
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([
    { voice: 'Cherry', verified: true },
    { voice: 'Nova', verified: false }
  ]);
  expect((await savedNarration(plans)).verified).toBe(false);
});

it('keeps a proven pair proven when the person switches away and back', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  await plans.verifySpeechPrefs(actor, { modelId: modelA, voice: 'Cherry' }, signal());
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelB, voice: 'Nova' });
  expect((await savedNarration(plans)).verified).toBe(false);
  // Voices are the model's own: the other model's voice is not offered here.
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([
    { voice: 'Nova', verified: false }
  ]);

  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  expect((await savedNarration(plans)).verified).toBe(true);
});

it('leaves a refused voice in the list, marked unproven', async () => {
  const plans = plansWith(async () => ({ ok: false, reason: '语音服务拒绝了请求' }));
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  await expect(
    plans.verifySpeechPrefs(actor, { modelId: modelA, voice: 'Cherry' }, signal())
  ).rejects.toMatchObject({ message: '语音服务拒绝了请求', statusCode: 422 });
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([
    { voice: 'Cherry', verified: false }
  ]);
});

it('answers in the UI language when no host speech route is wired', async () => {
  const plans = plansWith(null);
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  const failure = await plans
    .verifySpeechPrefs(actor, { modelId: modelA, voice: 'Cherry' }, signal())
    .then(
      () => undefined,
      (cause: unknown) => cause
    );
  expect(failure).toMatchObject({ statusCode: 422 });
  const message = (failure as Error).message;
  expect(message).toContain('语音模型验证失败');
  expect(message).not.toContain('app_host_speech_unavailable');
});

it('refuses to prove a voice that was never saved, instead of creating it', async () => {
  const synthesize = vi.fn(async () => ({ ok: true as const }));
  const plans = plansWith(synthesize);
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: '' });
  await expect(
    plans.verifySpeechPrefs(actor, { modelId: modelA, voice: 'Nova' }, signal())
  ).rejects.toMatchObject({ statusCode: 409 });
  // A proof never adds a voice: only saving one does, so a removal cannot be undone
  // by a late answer.
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([]);
  expect(synthesize).toHaveBeenCalledTimes(1);
});

it('asks for a model and voice before verifying', async () => {
  const synthesize = vi.fn();
  const plans = plansWith(synthesize);
  await plans.initialize();
  await expect(plans.verifySpeechPrefs(actor, {}, signal())).rejects.toMatchObject({
    statusCode: 400
  });
  expect(synthesize).not.toHaveBeenCalled();
});

it('forgets a voice, and empties the choice when it was the one in use', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Nova' });
  await plans.verifySpeechPrefs(actor, { modelId: modelA, voice: 'Nova' }, signal());

  await plans.removeSpeechVoice(actor, { modelId: modelA, voice: 'Cherry' });
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([
    { voice: 'Nova', verified: true }
  ]);
  expect((await savedNarration(plans)).voice).toBe('Nova');

  await plans.removeSpeechVoice(actor, { modelId: modelA, voice: 'Nova' });
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([]);
  expect((await savedNarration(plans)).voice).toBe('');
  expect(await plans.narrationVerified(actor.ownerId, 'gateway-tts', modelA, 'Nova')).toBe(false);
});

it('never gates a person’s own macOS voice', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'macos-speech', modelId: '', voice: 'Tingting' });
  expect((await narration(plans)).verified).toBe(true);
  expect(await plans.narrationVerified(actor.ownerId, 'macos-speech', '', 'Tingting')).toBe(true);
});

// Interleaved changes used to be decided by timing. These hold one operation at a
// chosen point and start a second, the way two requests from the page and a
// conversation arrive together, and pin the outcome that keeps the rows agreeing.

it('does not bring back a voice that was removed while the provider answered', async () => {
  let answering!: () => void;
  const answered = new Promise<void>((resolve) => {
    answering = resolve;
  });
  const plans = plansWith(async () => {
    await answered;
    return { ok: true as const };
  });
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  const verifying = plans.verifySpeechPrefs(actor, { modelId: modelA, voice: 'Cherry' }, signal());
  // The synthesis is in flight and holds nothing; the voice is removed meanwhile.
  await Promise.resolve();
  const removing = plans.removeSpeechVoice(actor, { modelId: modelA, voice: 'Cherry' });
  answering();
  await removing;
  await expect(verifying).rejects.toMatchObject({ statusCode: 409 });
  // The removal stands: no list entry and no proof came back with the late answer.
  expect(voiceList((await savedNarration(plans)).voices)).toEqual([]);
  expect(await plans.narrationVerified(actor.ownerId, 'gateway-tts', modelA, 'Cherry')).toBe(false);
});

it('does not clear a voice another request chose while it was being removed', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Nova' });
  const coordinate = database.coordinate.bind(database);
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting = 0;
  const spy = vi
    .spyOn(database, 'coordinate')
    .mockImplementation(async <T>(key: string, task: () => Promise<T>): Promise<T> => {
      if (key === 'knowledge-subscription-speech:' + actor.ownerId) {
        waiting++;
        if (waiting === 1) await held;
        else release();
      }
      return coordinate(key, task);
    });
  try {
    // Removal is in use ("Nova"), and a switch to it arrives at the same time.
    await Promise.all([
      plans.removeSpeechVoice(actor, { modelId: modelA, voice: 'Nova' }),
      plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Nova' })
    ]);
  } finally {
    spy.mockRestore();
  }
  // Whichever ran first, the rows agree: the voice is gone and nothing is chosen,
  // or it is chosen and present. It is never chosen and absent.
  const prefs = await savedNarration(plans);
  const present = prefs.voices.some((row) => row.voice === prefs.voice);
  expect(prefs.voice === '' || present).toBe(true);
});

it('guards voices and sources with separate locks, so neither waits on the other', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  const keys: string[] = [];
  const coordinate = database.coordinate.bind(database);
  const spy = vi
    .spyOn(database, 'coordinate')
    .mockImplementation(async <T>(key: string, task: () => Promise<T>): Promise<T> => {
      keys.push(key);
      return coordinate(key, task);
    });
  try {
    await plans.removeSpeechVoice(actor, { modelId: modelA, voice: 'Cherry' });
    await plans.removeSource(actor, { sourceId: newEntityId() });
  } finally {
    spy.mockRestore();
  }
  // One lock per kind of change, both scoped to the person.
  expect(keys).toEqual([
    'knowledge-subscription-speech:' + actor.ownerId,
    'knowledge-subscription-sources:' + actor.ownerId
  ]);
});

// Adding a voice and switching to it are separate decisions in a conversation. These
// pin that adding never speaks for the person, and that results name the model.

it('adds a voice for another model without changing the narration in use', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  const added = gatewayAnswer(
    await plans.saveSpeechPrefs(actor, {
      provider: 'gateway-tts',
      modelId: modelB,
      voice: 'Nova',
      activate: false
    })
  );
  expect(added).toMatchObject({ switched: false, modelName: 'glm-voice' });
  expect(added.message).toContain('添加到 glm-voice');
  expect(added.message).toContain('没有改变');
  // The voice is there for its model, and nothing else moved.
  expect(voiceList(added.voices)).toEqual([{ voice: 'Nova', verified: false }]);
  expect(await narration(plans)).toMatchObject({ modelId: modelA, voice: 'Cherry' });
});

// The assistant was stopping after "added". The result now says what is left to
// ask, and these pin it for every combination of proven and in use.

it('says to ask about proving and switching after adding an unproven voice for another model', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  const added = gatewayAnswer(
    await plans.saveSpeechPrefs(actor, {
      provider: 'gateway-tts',
      modelId: modelB,
      voice: 'Nova',
      activate: false
    })
  );
  expect(added.nextStep).toEqual({ askVerify: true, askSwitch: true });
  expect(added.message).toContain('先问用户要不要现在验证');
  expect(added.message).toContain('再问要不要切换');
});

it('skips the proving question for a voice that is already proven', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelB,
    voice: 'Nova',
    activate: false
  });
  await plans.verifySpeechPrefs(actor, { modelId: modelB, voice: 'Nova' }, signal());
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  // Adding a voice the person already proved earlier: only the switch is open.
  const added = gatewayAnswer(
    await plans.saveSpeechPrefs(actor, {
      provider: 'gateway-tts',
      modelId: modelB,
      voice: 'Nova',
      activate: false
    })
  );
  expect(added.nextStep).toEqual({ askVerify: false, askSwitch: true });
  expect(added.message).toContain('已验证的音色');
});

it('has nothing left to ask once the person switched to a proven voice', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelB,
    voice: 'Nova',
    activate: false
  });
  await plans.verifySpeechPrefs(actor, { modelId: modelB, voice: 'Nova' }, signal());
  const switched = gatewayAnswer(
    await plans.saveSpeechPrefs(actor, {
      provider: 'gateway-tts',
      modelId: modelB,
      voice: 'Nova',
      activate: true
    })
  );
  expect(switched.switched).toBe(true);
  expect(switched).not.toHaveProperty('nextStep');
  expect(switched.message).not.toContain('问');
});

it('still asks about proving after switching to an unproven voice', async () => {
  const plans = plansWith();
  await plans.initialize();
  const switched = gatewayAnswer(
    await plans.saveSpeechPrefs(actor, {
      provider: 'gateway-tts',
      modelId: modelA,
      voice: 'Cherry',
      activate: true
    })
  );
  // Already in use, so there is no switch to ask about; the proof is still missing.
  expect(switched.nextStep).toEqual({ askVerify: true, askSwitch: false });
  expect(switched.message).toContain('要不要现在验证');
});

it('remembers, per model, which voice was used last, and only when it was chosen', async () => {
  const plans = plansWith();
  await plans.initialize();
  const lastUsed = async (modelId: string) =>
    Object.fromEntries(
      (await plans.voiceReport(actor, modelId)).voices.map((row) => [row.voice, row.lastUsedAt])
    );
  // Saving a voice for a model does not make it "last used": it was not chosen.
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelA,
    voice: 'First',
    activate: false
  });
  expect(await lastUsed(modelA)).toEqual({ First: 0 });
  // Choosing one does.
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelA,
    voice: 'Second',
    activate: true
  });
  expect(await lastUsed(modelA)).toMatchObject({ First: 0 });
  expect((await lastUsed(modelA)).Second).toBeGreaterThan(0);
  // Choosing another replaces it: a model has exactly one last-used voice.
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelA,
    voice: 'First',
    activate: true
  });
  expect(await lastUsed(modelA)).toMatchObject({ First: expect.any(Number), Second: 0 });
  // Another model keeps its own; choosing there leaves this one alone.
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelB,
    voice: 'Other',
    activate: true
  });
  expect((await lastUsed(modelA)).First).toBeGreaterThan(0);
  expect((await lastUsed(modelB)).Other).toBeGreaterThan(0);
});

it('switches only when asked to, and says so with the model name', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelA,
    voice: 'Cherry',
    activate: true
  });
  expect(await narration(plans)).toMatchObject({ modelId: modelA, voice: 'Cherry' });
  // Without the flag the page's meaning is kept: save and switch.
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelB, voice: 'Nova' });
  expect(await narration(plans)).toMatchObject({ modelId: modelB, voice: 'Nova' });
});

it('refuses to add an empty voice when not switching', async () => {
  const plans = plansWith();
  await plans.initialize();
  await expect(
    plans.saveSpeechPrefs(actor, {
      provider: 'gateway-tts',
      modelId: modelA,
      voice: '',
      activate: false
    })
  ).rejects.toMatchObject({ statusCode: 400 });
});

it('reports the model by name, and never as a bare id', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  const proved = await plans.verifySpeechPrefs(
    actor,
    { modelId: modelA, voice: 'Cherry' },
    signal()
  );
  expect(proved.modelName).toBe('qwen-tts-flash');
  expect(JSON.stringify(proved.message)).not.toContain(modelA);
  const report = await plans.voiceReport(actor, modelB);
  expect(report).toMatchObject({
    modelName: 'glm-voice',
    currentVoice: '',
    currentVoiceVerified: false
  });
});

it('says whether a removed voice was the one in use', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  // Added without switching, so Cherry stays the voice in use.
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelA,
    voice: 'Spare',
    activate: false
  });
  // Removing one that is not in use is a plain removal: no follow-up needed.
  const spare = await plans.removeSpeechVoice(actor, { modelId: modelA, voice: 'Spare' });
  expect(spare).toMatchObject({ wasInUse: false, modelName: 'qwen-tts-flash' });
  expect(spare.message).toContain('没有改变');
  // Removing the one in use leaves nothing chosen, which the person must resolve.
  const inUse = await plans.removeSpeechVoice(actor, { modelId: modelA, voice: 'Cherry' });
  expect(inUse).toMatchObject({ wasInUse: true, currentVoice: '', voices: [] });
  expect(inUse.message).toContain('需要从剩下的音色里重新选择');
});

// A deleted catalog model's id is never reused, so its saved voices can never
// be matched again. Forgetting the model drops them all and the choice with it.
it('forgets every saved voice of a deleted speech model, and the choice of it', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  await plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelA,
    voice: 'Spare',
    activate: false
  });
  await plans.verifySpeechPrefs(actor, { modelId: modelA, voice: 'Cherry' }, signal());
  // Another model of the same person stays untouched.
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelB, voice: 'Nova' });

  await plans.forgetSpeechModel(actor, modelA);

  expect((await plans.voiceReport(actor, modelA)).voices).toEqual([]);
  expect(await plans.speechPrefs(actor)).toMatchObject({ modelId: modelB, voice: 'Nova' });
  const { rows } = await database.query(
    'SELECT model_id, voice FROM knowledge_subscription_speech_voice_options WHERE owner_id=? ORDER BY model_id',
    [actor.ownerId]
  );
  expect(rows).toEqual([{ model_id: modelB, voice: 'Nova' }]);
  // Only Cherry was ever proven, and it belonged to the deleted model.
  const { rows: verified } = await database.query(
    'SELECT model_id FROM knowledge_subscription_speech_verified WHERE owner_id=?',
    [actor.ownerId]
  );
  expect(verified).toEqual([]);
});

it('serializes deleted-model cleanup after an in-flight voice save', async () => {
  const plans = plansWith();
  await plans.initialize();
  let entered!: () => void;
  let release!: () => void;
  const checkingModel = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const finishModelCheck = new Promise<void>((resolve) => {
    release = resolve;
  });
  plans.ttsModelIds = async () => {
    entered();
    await finishModelCheck;
    return [modelA, modelB];
  };

  const saving = plans.saveSpeechPrefs(actor, {
    provider: 'gateway-tts',
    modelId: modelA,
    voice: 'Cherry'
  });
  await checkingModel;
  const forgetting = plans.forgetSpeechModel(actor, modelA);
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  await Promise.all([saving, forgetting]);

  expect(await plans.speechPrefs(actor)).toBeNull();
  expect((await plans.voiceReport(actor, modelA)).voices).toEqual([]);
});

it('forgetting a speech model that was the one in use leaves no narration chosen', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });

  await plans.forgetSpeechModel(actor, modelA);

  expect(await plans.speechPrefs(actor)).toBeNull();
});

it('forgets only the owner whose model was deleted', async () => {
  const plans = plansWith();
  await plans.initialize();
  await plans.saveSpeechPrefs(actor, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });
  await plans.saveSpeechPrefs(other, { provider: 'gateway-tts', modelId: modelA, voice: 'Cherry' });

  await plans.forgetSpeechModel(actor, modelA);

  expect(await plans.speechPrefs(other)).toMatchObject({ modelId: modelA, voice: 'Cherry' });
});
