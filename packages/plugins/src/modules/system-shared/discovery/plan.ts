import { capabilityActionText } from '@keeco/contracts';
import { named, drafts, entryTools, entryRequest } from './contributions.js';
import { requestText } from '../../../libraries/devices/request.js';
import { directRead, normalizedRead } from './reads.js';
import { jobTools, jobMatches } from './jobs.js';
import {
  personalScheduleTool,
  calendarIntent,
  reminderAtPlace,
  alarm,
  timer,
  manage,
  legacy,
  scheduleQualifier,
  clockMatches
} from './schedule.js';
import { wirelessRequest, nfcRequest, wirelessEntry } from './wireless.js';
import {
  librarySearch,
  musicLibrary,
  playbackRequest,
  playbackMatches,
  playbackSearch
} from './media.js';
import { healthRequest, healthCandidates, healthEntry } from './health.js';
import { messageRequest, messageMatches, isMessageBody } from './messages.js';
import {
  batchExport,
  requestsBatchExport,
  existingPhotoPreview,
  photoLibraryReads,
  photoSave,
  requestsPhotoSave,
  folder,
  scopedSource,
  selectionTool,
  selectionMatches,
  pickerMatches,
  pickerQualifier
} from './selection.js';
import { manualEntries, indirectEntries, referenceLookups, requestedHandoff } from './handoffs.js';
import { mapRequest, mapSearch, fixedOrigin, mapScope, mapMatches, mapSearchTerm } from './maps.js';

// Match the original request before ranking. Tool searches may refine these choices
// but never substitute for the user's words when deciding which actions to offer.
export function planDeviceRequest(prompt: string) {
  const text = requestText(prompt);
  const request = capabilityActionText(text, true);
  const parts = request.split(/[,，。;；\n]|然后|并且?|再帮我|\band(?: then)?\b/iu);
  const readText = normalizedRead(prompt);
  const preview =
    !!request.trim() && parts.every((part) => !part.trim() || existingPhotoPreview(part));
  const read = preview ? undefined : directRead(readText);
  const namedRequests = [...named].filter(([, rule]) => rule.requestedName(prompt));
  const { editor, localSchedule } = calendarIntent(request);
  const preferred = new Set<string>();
  for (const [tool] of namedRequests) preferred.add(tool);
  let draftRequest = false;
  let handoff = false;
  const other: string[] = [];
  let clock = false;
  const jobs = new Set<string>();
  const scheduleTools = new Set<string>();
  const maps = new Set<string>();
  // A missing creation receipt is not permission to find a replacement by name.
  const receiptOnly =
    /(?:只|仅|必须)(?:能|可)?(?:凭|认|在|有|按|根据|使用|用|处理)[^,，。;；\n]{0,24}回执|\b(?:only (?:use|using|with|from)|using only) (?:\w+ ){0,5}receipt\b/iu.test(
      request
    );
  const separateReads = new Set(receiptOnly ? parts.map((part) => directRead(part.trim())) : []);
  const scope = mapScope(text, parts);
  const albumExcluded =
    /(?:不|别|勿|禁止|无需)[^,，。;；\n]{0,20}(?:存|添加|放|导出)[^,，。;；\n]{0,12}(?:相册|相簿|图库)|\b(?:not|never|don['’]t|without)\b[^,.;\n]{0,40}\b(?:to|in|into) (?:my |the )?(?:photos|album|gallery|camera roll|photo library)\b/iu.test(
      text
    );
  const messages = new Set<string>();
  const selections = new Set<string>();
  let messageBody = false;
  let wireless = false;
  let nfc = false;
  let playback = false;
  let health = false;
  let entryMatched = false;
  let existing = false;
  for (const part of parts) {
    if (namedRequests.some(([, rule]) => rule.topic.test(part))) continue;
    if (messageBody && isMessageBody(part)) continue;
    messageBody = false;
    const target = requestedHandoff(part);
    const draft = drafts.some((rule) => rule.topic.test(part));
    const source = scopedSource(part, selections.has('device.folders.read'));
    if (source && (!draft || target === 'device.file.share')) {
      selections.add(source);
      preferred.add(source);
    }
    if (target) {
      handoff = true;
      preferred.add(target);
      continue;
    }
    if (draft) {
      draftRequest = true;
      continue;
    }
    const message = messageRequest(part);
    if (message) {
      preferred.add(message);
      messages.add(message);
      messageBody = message === 'device.sms.compose';
      continue;
    }
    const launch = entryRequest(part);
    if (launch) {
      entryMatched = true;
      for (const action of launch) preferred.add(action);
      continue;
    }
    if (source) continue;
    if (read) {
      preferred.add(read);
      continue;
    }
    if (!albumExcluded && requestsPhotoSave(part)) {
      preferred.add(photoSave);
      continue;
    }
    const selection = selectionTool(part);
    if (selection) {
      selections.add(selection);
      preferred.add(selection);
      continue;
    }
    const tag = nfcRequest(part);
    if (tag) {
      nfc = true;
      if (tag !== 'manual') preferred.add(tag);
      continue;
    }
    const player = playbackRequest(part, playback);
    if (player) {
      playback = true;
      for (const name of player) preferred.add(name);
      continue;
    }
    if (librarySearch.test(part)) {
      preferred.add(musicLibrary);
      continue;
    }
    const metrics = healthRequest(part);
    if (metrics) {
      health = true;
      for (const name of metrics) preferred.add(name);
      continue;
    }
    if (requestsBatchExport(part)) {
      preferred.add(batchExport);
      continue;
    }
    const requested = jobTools(part);
    if (requested.length) {
      for (const tool of requested) {
        jobs.add(tool);
        preferred.add(tool);
      }
      continue;
    }
    if (alarm.test(part) || timer.test(part)) {
      clock = true;
      if (manage.test(part)) {
        existing ||= /keeco/iu.test(part);
        continue;
      }
      if (alarm.test(part)) preferred.add('device.clock.alarm');
      if (timer.test(part)) preferred.add('device.timer.start');
      continue;
    }
    const match = personalScheduleTool(part);
    const schedule = editor && match === 'device.event.create' ? 'device.calendar.create' : match;
    if (schedule) {
      scheduleTools.add(schedule);
      preferred.add(schedule);
      if (schedule === reminderAtPlace) {
        maps.add(mapSearch);
        preferred.add(mapSearch);
      }
      continue;
    }
    if (!part.trim()) continue;
    const matchWireless = wirelessRequest(part);
    if (matchWireless) {
      wireless = true;
      if (matchWireless !== 'manual') preferred.add(matchWireless);
      continue;
    }
    const map = fixedOrigin(part) ? [mapSearch] : mapRequest(part.trim());
    if (map) {
      for (const name of map) {
        if (scope.blockedMap(name)) continue;
        maps.add(name);
        preferred.add(name);
      }
    } else other.push(part.trim());
  }
  const remaining = other.filter(
    (part) =>
      !(scope.fixed && /^(?:终点|目的地)/u.test(part)) &&
      scheduleQualifier(part, scheduleTools) &&
      pickerQualifier(part, selections)
  );
  const accepts = (name: string) => {
    if (!name.startsWith('device.')) return true;
    if (preview && photoLibraryReads.has(name)) return false;
    if (receiptOnly && referenceLookups.has(name) && !separateReads.has(name)) return false;
    if (named.has(name)) return preferred.has(name);
    if (manualEntries.has(name) || name === photoSave) return preferred.has(name);
    if (!scope.allows(name, remaining, scheduleTools.has(reminderAtPlace))) return false;
    if (
      scheduleTools.has(reminderAtPlace) &&
      ['device.reminder.create', 'device.reminders.read'].includes(name)
    )
      return scheduleTools.has(name);
    const map = mapMatches(name, maps, request, remaining);
    if (map !== undefined) return map;
    if (
      name === 'device.folder.grant' &&
      (selections.has('device.folders.read') || (folder.test(prompt) && !folder.test(request)))
    )
      return preferred.has(name);
    if (
      draftRequest &&
      indirectEntries.has(name) &&
      !remaining.some((part) =>
        /打开|启动|复制|剪贴板|\b(?:open|launch|copy|clipboard)\b/iu.test(part)
      )
    )
      return false;
    const selected = selectionMatches(name, selections, prompt, request);
    if (selected !== undefined) return selected;
    if ((draftRequest || handoff) && !remaining.length && !existing) return preferred.has(name);
    // An editor handoff does not authorize a provider write if the editor is absent.
    if (name === 'device.event.create' && (editor || scheduleTools.has('device.calendar.create')))
      return false;
    if (selections.size && !remaining.length && !existing) return preferred.has(name);
    if (!pickerMatches(name, selections, remaining) || !messageMatches(name, messages, remaining))
      return false;
    if (entryTools.has(name)) return preferred.has(name);
    if (
      preferred.has(batchExport) &&
      !remaining.length &&
      [
        'device.file.export',
        'device.file.share',
        'device.file.pick',
        'device.folder.grant',
        'device.provider.publish'
      ].includes(name)
    )
      return preferred.has(name);
    if (
      entryMatched &&
      !remaining.length &&
      ['device.camera.capture', 'device.file.pick', 'device.media.pick'].includes(name)
    )
      return false;
    if (legacy.has(name)) return existing;
    if (health && healthEntry(name)) return preferred.has(name);
    if (nfc && name === 'device.nfc.read') return preferred.has(name);
    if (!playbackMatches(name, preferred, playback)) return false;
    if (wireless && wirelessEntry(name)) return preferred.has(name);
    if (!jobMatches(name, jobs)) return false;
    return !clock || clockMatches(name, request, preferred);
  };
  return {
    request,
    readText,
    read,
    preferred,
    localSchedule,
    accepts,
    rankText:
      (read ||
        clock ||
        draftRequest ||
        handoff ||
        namedRequests.length ||
        preferred.has(batchExport) ||
        preferred.has(photoSave) ||
        messages.size ||
        selections.size ||
        entryMatched ||
        jobs.size ||
        maps.size ||
        scheduleTools.size ||
        wireless ||
        nfc ||
        playback ||
        health) &&
      !existing
        ? remaining.join(' ')
        : preview
          ? ''
          : text,
    candidates(names: ReadonlyArray<{ name: string }>) {
      return healthCandidates(preferred, names);
    },
    search(
      query: string,
      acceptsEntry: (name: string) => boolean,
      available?: (name: string) => boolean
    ) {
      const action = capabilityActionText(requestText(query), true);
      const media = playbackSearch(action, preferred, playback, available);
      if (media) return media;
      if (scheduleTools.has(reminderAtPlace) && personalScheduleTool(action) === reminderAtPlace)
        return 'reminder.location';
      const map = mapSearchTerm(action, maps, scheduleTools.has(reminderAtPlace), available);
      if (map) return map;
      const source = scopedSource(action);
      if (source && selections.has(source)) return source.slice('device.'.length);
      if (read && directRead(normalizedRead(query)) === read) return read.slice('device.'.length);
      const target = requestedHandoff(capabilityActionText(query, true));
      if (target && preferred.has(target)) return target.slice('device.'.length);
      // The shared "device" prefix alone matches unrelated tools on unsupported phones.
      if (clock && alarm.test(query) && !existing) return 'clock.alarm';
      if (clock && timer.test(query) && !existing) return 'timer.start';
      if (preferred.has(batchExport) && requestsBatchExport(query)) return 'files.export';
      if (preferred.has(photoSave) && requestsPhotoSave(action)) return 'photo.save';
      const selection = selectionTool(capabilityActionText(query, true));
      if (selection && selections.has(selection)) return selection.slice('device.'.length);
      const message = messageRequest(capabilityActionText(query, true));
      if (message && messages.has(message)) return message.slice('device.'.length);
      const requested = wirelessRequest(query);
      if (requested && preferred.has(requested)) return requested.slice('device.'.length);
      const schedule = personalScheduleTool(query);
      if (schedule && scheduleTools.has(schedule) && acceptsEntry(schedule))
        return schedule.slice('device.'.length);
      return query;
    }
  };
}
