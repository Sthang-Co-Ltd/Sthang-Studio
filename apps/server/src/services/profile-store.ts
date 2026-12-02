import fs from 'node:fs/promises';
import path from 'node:path';
import { nanoid } from 'nanoid';
import { DEFAULT_CAPTION_APPEARANCE, PRIVACY_UPGRADE_NOTICE_VERSION, isProfileImport, normalizeCaptionAppearance, normalizeVideoExportSettings } from '@kcs/shared';
import type {
  AppProfile,
  CaptionAppearance,
  CaptionProject,
  CaptionSegment,
  ConsentState,
  CorrectionEvent,
  CorrectionRule,
  CorrectionSuggestionKind,
  TimingQuality,
  TimingSource,
  VideoExportPreset,
  VideoExportSettings,
} from '@kcs/shared';
import { config } from '../config.js';
import { APP_VERSION } from '../version.js';
import { mediaFingerprint } from './cache.js';
import { normalizeForMatch } from './tokenizer.js';

const DEFAULT_PROFILE: AppProfile = {
  version: 1,
  defaultVocabulary: [],
  styles: [{ id: 'my-tiktok-style', name: 'My TikTok Style', mode: 'dynamic', maxChars: 18 }],
  captionAppearances: [],
  videoExportPresets: [],
  topicPacks: [],
  correctionRules: [],
  correctionEvents: [],
  preferences: {
    reviewPreRollMs: 450,
    reviewPostRollMs: 300,
    autoLoopReview: true,
    autoPlayNextReview: true,
    reviewFocusMode: 'brackets-label',
    qaProfileId: 'khmer-tiktok-comfortable',
    qaCustom: {},
    autosaveDelayMs: 2200,
    waveformMode: 'waveform',
    waveformZoom: 2,
    analyticsConsent: 'unset',
    khmerContributionConsent: 'unset',
  },
  updatedAt: new Date(0).toISOString(),
};

let profileInitialization: Promise<AppProfile> | null = null;

function uniqueLines(lines: unknown): string[] {
  if (!Array.isArray(lines)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of lines) {
    const line = String(value || '').trim().slice(0, 300);
    if (!line) continue;
    const key = line.toLocaleLowerCase('en');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line);
    if (out.length >= 300) break;
  }
  return out;
}

function consentState(value: unknown): ConsentState {
  return ['declined', 'granted'].includes(String(value)) ? value as ConsentState : 'unset';
}

function upgradeNoticeVersion(value: unknown) {
  const raw = String(value || '').trim();
  return raw ? raw.slice(0, 16) : undefined;
}

function timingSource(value: unknown): TimingSource | undefined {
  return ['stt', 'stt-split', 'interpolated', 'manual'].includes(String(value)) ? value as TimingSource : undefined;
}

function timingQuality(value: unknown): TimingQuality | undefined {
  return ['high', 'medium', 'low'].includes(String(value)) ? value as TimingQuality : undefined;
}

const MAX_VIDEO_EXPORT_PRESETS = 20;

function presetName(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80).trim();
}

function presetNameKey(name: string): string {
  return name.normalize('NFC').toLocaleLowerCase('en');
}

function presetTimestamp(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : fallback;
}

function safeVideoExportSettings(value: unknown): VideoExportSettings {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const stringValue = (item: unknown) => typeof item === 'string' ? item : undefined;
  const numericValue = (item: unknown) => typeof item === 'string' || typeof item === 'number' ? item : undefined;
  // Imported JSON can contain arbitrary nested objects; never pass them to Number() in the shared normalizer.
  return normalizeVideoExportSettings({
    resolution: stringValue(raw.resolution),
    frameRate: numericValue(raw.frameRate),
    quality: stringValue(raw.quality),
    codec: stringValue(raw.codec),
    encoder: stringValue(raw.encoder),
    customBitrateMbps: numericValue(raw.customBitrateMbps),
  } as Partial<VideoExportSettings>);
}

function normalizeVideoExportPresets(value: unknown): VideoExportPreset[] {
  if (!Array.isArray(value)) return [];
  const presets: VideoExportPreset[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  const now = new Date().toISOString();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const raw = entry as Partial<VideoExportPreset>;
    const name = presetName(raw.name);
    if (!name) continue;
    const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(raw.id) ? raw.id : nanoid(12);
    const nameKey = presetNameKey(name);
    if (ids.has(id) || names.has(nameKey)) continue;
    const createdAt = presetTimestamp(raw.createdAt, now);
    presets.push({
      id, name,
      settings: safeVideoExportSettings(raw.settings),
      createdAt,
      updatedAt: presetTimestamp(raw.updatedAt, createdAt),
    });
    ids.add(id);
    names.add(nameKey);
    if (presets.length >= MAX_VIDEO_EXPORT_PRESETS) break;
  }
  return presets;
}

function requiredVideoExportSettings(value: unknown): VideoExportSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Choose valid video export settings.');
  }
  return safeVideoExportSettings(value);
}

export class VideoExportPresetNotFoundError extends Error {}
export class VideoExportPresetConflictError extends Error {}

function normalizeProfile(value: unknown): AppProfile {
  const raw = value && typeof value === 'object' ? value as Partial<AppProfile> : {};
  const styles = Array.isArray(raw.styles)
    ? raw.styles
      .filter((x): x is NonNullable<typeof x> => Boolean(x && typeof x === 'object'))
      .map((x) => ({
        id: String(x.id || nanoid(8)).slice(0, 80),
        name: String(x.name || 'Caption grouping').trim().slice(0, 80),
        mode: ['dynamic', 'word', 'phrase', 'single-line'].includes(String(x.mode)) ? x.mode : 'dynamic',
        maxChars: Math.max(6, Math.min(80, Number(x.maxChars || 18))),
      }))
      .slice(0, 20)
    : DEFAULT_PROFILE.styles;

  const captionAppearances = Array.isArray(raw.captionAppearances)
    ? raw.captionAppearances
      .filter((x): x is NonNullable<typeof x> => Boolean(x && typeof x === 'object'))
      .map((x) => {
        const now = new Date().toISOString();
        return {
          id: String(x.id || nanoid(10)).slice(0, 80),
          name: String(x.name || 'Caption appearance').trim().slice(0, 80) || 'Caption appearance',
          appearance: normalizeCaptionAppearance(x.appearance),
          createdAt: String(x.createdAt || now),
          updatedAt: String(x.updatedAt || now),
        };
      })
      .slice(0, 20)
    : [];

  const videoExportPresets = normalizeVideoExportPresets(raw.videoExportPresets);

  const topicPacks = Array.isArray(raw.topicPacks)
    ? raw.topicPacks
      .filter((x): x is NonNullable<typeof x> => Boolean(x && typeof x === 'object'))
      .map((x) => ({
        id: String(x.id || nanoid(8)).slice(0, 80),
        name: String(x.name || 'Topic pack').trim().slice(0, 80),
        description: String(x.description || '').trim().slice(0, 6000),
        vocabulary: uniqueLines(x.vocabulary),
        createdAt: String(x.createdAt || new Date().toISOString()),
        updatedAt: String(x.updatedAt || new Date().toISOString()),
      }))
      .slice(0, 50)
    : [];

  const correctionRules = Array.isArray(raw.correctionRules)
    ? raw.correctionRules
      .filter((x): x is CorrectionRule => Boolean(x && typeof x === 'object' && x.canonical))
      .map((x) => ({
        id: String(x.id || nanoid(8)),
        kind: x.kind === 'alias' ? 'alias' as const : 'protected-term' as const,
        canonical: String(x.canonical).trim().slice(0, 300),
        aliases: uniqueLines(x.aliases),
        sourceCorrectionId: x.sourceCorrectionId ? String(x.sourceCorrectionId) : undefined,
        createdAt: String(x.createdAt || new Date().toISOString()),
      }))
      .slice(-500)
    : [];

  const correctionEvents = Array.isArray(raw.correctionEvents)
    ? raw.correctionEvents
      .filter((x): x is CorrectionEvent => Boolean(x && typeof x === 'object' && x.id && x.projectId))
      .map((x) => ({
        ...x,
        originalText: String(x.originalText || '').slice(0, 1000),
        correctedText: String(x.correctedText || '').slice(0, 1000),
        suggestedVocabularyLine: String(x.suggestedVocabularyLine || '').slice(0, 600),
        sourceTimingSource: timingSource(x.sourceTimingSource),
        sourceTimingQuality: timingQuality(x.sourceTimingQuality),
        sourceConfidence: Number.isFinite(Number(x.sourceConfidence)) ? Math.max(0, Math.min(1, Number(x.sourceConfidence))) : undefined,
        sourceTextModel: x.sourceTextModel ? String(x.sourceTextModel).slice(0, 120) : undefined,
        sourceEngineVersion: x.sourceEngineVersion ? String(x.sourceEngineVersion).slice(0, 80) : undefined,
      }))
      .slice(-500)
    : [];

  const preferences: AppProfile['preferences'] = raw.preferences && typeof raw.preferences === 'object'
    ? {
      ...(raw.preferences.interfaceLanguage === 'en' || raw.preferences.interfaceLanguage === 'km'
        ? { interfaceLanguage: raw.preferences.interfaceLanguage } : {}),
      reviewPreRollMs: Math.max(0, Math.min(3000, Number(raw.preferences.reviewPreRollMs ?? 450))),
      reviewPostRollMs: Math.max(0, Math.min(3000, Number(raw.preferences.reviewPostRollMs ?? 300))),
      autoLoopReview: raw.preferences.autoLoopReview !== false,
      autoPlayNextReview: raw.preferences.autoPlayNextReview !== false,
      reviewFocusMode: ['brackets-label', 'brackets', 'off'].includes(String(raw.preferences.reviewFocusMode))
        ? raw.preferences.reviewFocusMode as 'brackets-label' | 'brackets' | 'off'
        : 'brackets-label',
      qaProfileId: ['khmer-tiktok-fast', 'khmer-tiktok-comfortable', 'capcut-srt', 'accessibility', 'custom'].includes(String(raw.preferences.qaProfileId))
        ? raw.preferences.qaProfileId
        : 'khmer-tiktok-comfortable',
      qaCustom: raw.preferences.qaCustom && typeof raw.preferences.qaCustom === 'object' ? raw.preferences.qaCustom : {},
      autosaveDelayMs: Math.max(800, Math.min(10000, Number(raw.preferences.autosaveDelayMs ?? 2200))),
      waveformMode: raw.preferences.waveformMode === 'spectrum' ? 'spectrum' : 'waveform',
      waveformZoom: Math.max(1, Math.min(24, Number(raw.preferences.waveformZoom ?? 2))),
      analyticsConsent: consentState(raw.preferences.analyticsConsent),
      khmerContributionConsent: consentState(raw.preferences.khmerContributionConsent),
      privacyUpgradeNoticeVersion: upgradeNoticeVersion(raw.preferences.privacyUpgradeNoticeVersion),
    }
    : DEFAULT_PROFILE.preferences;

  return {
    version: 1,
    defaultVocabulary: uniqueLines(raw.defaultVocabulary),
    styles: styles.length ? styles : DEFAULT_PROFILE.styles,
    captionAppearances,
    ...(raw.lastVideoExportSettings && typeof raw.lastVideoExportSettings === 'object' && !Array.isArray(raw.lastVideoExportSettings)
      ? { lastVideoExportSettings: safeVideoExportSettings(raw.lastVideoExportSettings) }
      : {}),
    videoExportPresets,
    topicPacks,
    correctionRules,
    correctionEvents,
    preferences,
    updatedAt: String(raw.updatedAt || new Date().toISOString()),
  };
}

async function exists(filePath: string) {
  return fs.stat(filePath).then(() => true).catch(() => false);
}

async function hasPriorStudioState(includeProfileFile = true) {
  if (includeProfileFile && await exists(config.profileFile)) return true;
  if (await exists(config.dataFile)) return true;
  if (await exists(config.jobsFile)) return true;

  const projectDir = path.join(path.dirname(config.dataFile), 'projects');
  const projectNames = await fs.readdir(projectDir).catch(() => [] as string[]);
  if (projectNames.some((name) => name.endsWith('.json') && name !== 'order.json')) return true;

  const historyNames = await fs.readdir(config.historyDir).catch(() => [] as string[]);
  return historyNames.length > 0;
}

function initialProfile(priorStudioState: boolean): AppProfile {
  return {
    ...DEFAULT_PROFILE,
    preferences: {
      ...DEFAULT_PROFILE.preferences,
      ...(priorStudioState ? {} : { privacyUpgradeNoticeVersion: PRIVACY_UPGRADE_NOTICE_VERSION }),
    },
    updatedAt: new Date().toISOString(),
  };
}

class SavedProfileReadError extends Error {
  constructor() { super('The saved Studio profile could not be read.'); }
}

async function readSavedProfile() {
  const bytes = await fs.readFile(config.profileFile);
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (value?.version !== 1 || !value.preferences || typeof value.preferences !== 'object' || Array.isArray(value.preferences)
      || ['defaultVocabulary', 'styles', 'topicPacks', 'correctionRules', 'correctionEvents', 'captionAppearances', 'videoExportPresets']
        .some((field) => field in value && !Array.isArray(value[field]))) {
      throw new Error('Invalid profile');
    }
    return structuredClone(normalizeProfile(value));
  } catch {
    throw new SavedProfileReadError();
  }
}

async function initializeMissingProfile() {
  if (profileInitialization) return profileInitialization;
  const task = (async () => {
    // Another request may have completed initialization between the original
    // ENOENT and this serialized task. Prefer that durable profile if it exists.
    try {
      return await readSavedProfile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }

    // Ignore profile.json itself here: this path is reached specifically because
    // it does not exist. Fresh v0.8 storage markers/order files are also ignored;
    // only durable prior-use evidence such as real projects/jobs/history counts.
    const priorStudioState = await hasPriorStudioState(false);
    return save(initialProfile(priorStudioState));
  })();
  profileInitialization = task;
  void task.finally(() => {
    if (profileInitialization === task) profileInitialization = null;
  }).catch(() => {});
  return task;
}

async function load(): Promise<AppProfile> {
  try {
    return await readSavedProfile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return structuredClone(await initializeMissingProfile());
    throw new SavedProfileReadError();
  }
}

async function atomicWrite(targetPath: string, content: string, quarantineExisting = false) {
  const dir = path.dirname(targetPath);
  await fs.mkdir(dir, { recursive: true });
  const tempPath = path.join(dir, `.${path.basename(targetPath)}.${nanoid(8)}.tmp`);
  try {
    await fs.writeFile(tempPath, content, 'utf8');
    if (quarantineExisting) {
      // Keep the live path in place until rename succeeds, including for concurrent readers.
      const backup = path.join(dir, `profile.corrupt-${Date.now()}-${nanoid(8)}.json`);
      await fs.copyFile(targetPath, backup, fs.constants.COPYFILE_EXCL);
    }
    await fs.rename(tempPath, targetPath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

let writeQueue = Promise.resolve();

function queueProfileWrite<T>(run: () => Promise<T>): Promise<T> {
  const execution = writeQueue.then(run);
  writeQueue = execution.then(() => {}, () => {});
  return execution;
}

type ProfileMutationOutcome<T> =
  | { save: false; result: T }
  | { save?: true; next: AppProfile; result?: (saved: AppProfile) => T };

function queueProfileMutation<T>(
  mutation: (current: AppProfile) => Promise<ProfileMutationOutcome<T>> | ProfileMutationOutcome<T>,
): Promise<T> {
  return queueProfileWrite(async (): Promise<T> => {
    const current = await load();
    const cloned = structuredClone(current);
    const outcome = await mutation(cloned);
    if ('save' in outcome && outcome.save === false) {
      return structuredClone(outcome.result);
    }
    const saved = await save(outcome.next);
    const result = outcome.result ? outcome.result(saved) : (saved as unknown as T);
    return structuredClone(result);
  });
}

async function save(profile: AppProfile, quarantineExisting = false): Promise<AppProfile> {
  const normalized = normalizeProfile({ ...profile, updatedAt: new Date().toISOString() });
  await atomicWrite(config.profileFile, JSON.stringify(normalized, null, 2), quarantineExisting);
  return structuredClone(normalized);
}

async function importProfile(value: unknown): Promise<AppProfile> {
  let imported: AppProfile;
  try {
    const raw: AppProfile = JSON.parse(JSON.stringify(value));
    const isRecord = (entry: unknown) => !!entry && typeof entry === 'object' && !Array.isArray(entry);
    if (!isProfileImport(raw)
      || ![raw.styles, raw.topicPacks, raw.correctionRules, raw.correctionEvents].every((rows) => rows.every(isRecord))
      || raw.correctionRules.some((rule) => typeof rule.canonical !== 'string' || !rule.canonical.trim())
      || raw.correctionEvents.some((event) => typeof event.id !== 'string' || !event.id || typeof event.projectId !== 'string' || !event.projectId)
      || [raw.captionAppearances, raw.videoExportPresets].some((rows) => rows !== undefined && !Array.isArray(rows))
      || (raw.lastVideoExportSettings !== undefined && !isRecord(raw.lastVideoExportSettings))) {
      throw new Error('Invalid profile');
    }
    imported = normalizeProfile(raw);
  } catch {
    throw new Error('This file is not a readable Studio profile. Choose a JSON file created by Export profile.');
  }
  imported.preferences = {
    ...imported.preferences, analyticsConsent: 'unset', khmerContributionConsent: 'unset',
    privacyUpgradeNoticeVersion: undefined,
  };
  return queueProfileWrite(async () => {
    let quarantineExisting = false;
    try {
      imported.preferences.privacyUpgradeNoticeVersion = (await load()).preferences.privacyUpgradeNoticeVersion;
    } catch (error) {
      if (!(error instanceof SavedProfileReadError)) throw error;
      quarantineExisting = true;
    }
    try {
      return await save(imported, quarantineExisting);
    } catch {
      throw new Error('Studio could not safely install the imported profile.');
    }
  });
}

function looksKhmer(value: string) {
  return /\p{Script=Khmer}/u.test(value);
}

function looksLatinEntity(value: string) {
  return /[A-Za-z]/.test(value) && (/[A-Z]/.test(value) || /\d/.test(value) || value.trim().split(/\s+/).length <= 5);
}

function compactComparable(value: string) {
  return value.normalize('NFC').toLocaleLowerCase('en').replace(/[\p{P}\p{S}\s]/gu, '');
}

function suggestCorrection(originalText: string, correctedText: string): {
  kind: CorrectionSuggestionKind;
  line: string;
} {
  const original = originalText.trim();
  const corrected = correctedText.trim();
  if (looksKhmer(original) && looksLatinEntity(corrected)) {
    return { kind: 'phonetic-alias', line: `${corrected} | ${original}` };
  }
  if (compactComparable(original) === compactComparable(corrected) || normalizeForMatch(original) === normalizeForMatch(corrected)) {
    return { kind: 'formatting', line: corrected };
  }
  if (looksLatinEntity(corrected)) {
    return { kind: 'protected-term', line: corrected };
  }
  return { kind: 'review', line: corrected };
}

function addVocabularyLine(lines: string[], line: string) {
  const cleaned = line.trim();
  if (!cleaned) return lines;
  const key = cleaned.toLocaleLowerCase('en');
  if (lines.some((x) => x.toLocaleLowerCase('en') === key)) return lines;
  return [...lines, cleaned];
}

function ruleFromEvent(event: CorrectionEvent): CorrectionRule {
  const parts = event.suggestedVocabularyLine.split('|').map((x) => x.trim()).filter(Boolean);
  return {
    id: nanoid(10),
    kind: event.suggestionKind === 'phonetic-alias' ? 'alias' : 'protected-term',
    canonical: parts[0] || event.correctedText.trim(),
    aliases: event.suggestionKind === 'phonetic-alias' ? parts.slice(1) : [],
    sourceCorrectionId: event.id,
    createdAt: new Date().toISOString(),
  };
}

export const profileStore = {
  get: () => load(),

  async setLastVideoExportSettings(value: unknown): Promise<AppProfile> {
    const input = structuredClone(value);
    return queueProfileMutation((current) => ({
      next: { ...current, lastVideoExportSettings: requiredVideoExportSettings(input) },
    }));
  },

  async upsertVideoExportPreset(value: unknown): Promise<AppProfile> {
    const input = structuredClone(value);
    return queueProfileMutation((current) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Choose a name and video export settings.');
      const raw = input as Partial<VideoExportPreset>;
      const name = presetName(raw.name);
      if (!name) throw new Error('Give the video export preset a name.');
      const settings = requiredVideoExportSettings(raw.settings);
      const requestedId = raw.id == null ? '' : raw.id;
      if (typeof requestedId !== 'string' || (requestedId && !/^[A-Za-z0-9_-]{1,80}$/.test(requestedId))) {
        throw new Error('Invalid video export preset ID.');
      }
      const currentPresets = current.videoExportPresets || [];
      const nameKey = presetNameKey(name);
      const matchingName = currentPresets.find((preset) => presetNameKey(preset.name) === nameKey);
      const existing = requestedId
        ? currentPresets.find((preset) => preset.id === requestedId)
        : matchingName;
      if (requestedId && !existing) throw new VideoExportPresetNotFoundError('Video export preset no longer exists.');
      if (matchingName && existing && matchingName.id !== existing.id) {
        throw new VideoExportPresetConflictError('Another video export preset already uses that name.');
      }
      if (!existing && currentPresets.length >= MAX_VIDEO_EXPORT_PRESETS) {
        throw new VideoExportPresetConflictError('You can save up to 20 video export presets. Delete one before saving a new preset.');
      }
      const now = new Date().toISOString();
      const nextPreset: VideoExportPreset = {
        id: existing?.id || nanoid(12), name, settings,
        createdAt: existing?.createdAt || now,
        updatedAt: now,
      };
      return { next: { ...current, videoExportPresets: [nextPreset, ...currentPresets.filter((preset) => preset.id !== nextPreset.id)] } };
    });
  },

  async deleteVideoExportPreset(id: string): Promise<AppProfile> {
    return queueProfileMutation((current) => {
      const presets = current.videoExportPresets || [];
      if (!presets.some((preset) => preset.id === id)) {
        throw new VideoExportPresetNotFoundError('Video export preset no longer exists.');
      }
      return { next: { ...current, videoExportPresets: presets.filter((preset) => preset.id !== id) } };
    });
  },

  async patch(value: unknown): Promise<AppProfile> {
    const raw = structuredClone(value) as Partial<AppProfile> | null;
    return queueProfileMutation((current) => {
      const input = raw && typeof raw === 'object' ? raw : {};
      const next: AppProfile = {
        ...current,
        defaultVocabulary: input.defaultVocabulary == null ? current.defaultVocabulary : uniqueLines(input.defaultVocabulary),
        styles: input.styles == null ? current.styles : normalizeProfile({ ...current, styles: input.styles }).styles,
        captionAppearances: input.captionAppearances == null ? current.captionAppearances : normalizeProfile({ ...current, captionAppearances: input.captionAppearances }).captionAppearances,
        topicPacks: input.topicPacks == null ? current.topicPacks : normalizeProfile({ ...current, topicPacks: input.topicPacks }).topicPacks,
        preferences: input.preferences == null
          ? current.preferences
          : normalizeProfile({ ...current, preferences: { ...current.preferences, ...input.preferences } }).preferences,
      };
      return { next };
    });
  },

  importProfile,
  replace: importProfile,

  async recordCaptionChanges(project: CaptionProject, before: CaptionSegment[], after: CaptionSegment[]) {
    const projectClone = structuredClone(project);
    const beforeClone = structuredClone(before);
    const afterClone = structuredClone(after);
    const sourceMediaFingerprint = mediaFingerprint(projectClone);

    return queueProfileMutation((current) => {
      const byId = new Map(beforeClone.map((caption) => [caption.id, caption]));
      const created: CorrectionEvent[] = [];

      afterClone.forEach((caption, index) => {
        const old = byId.get(caption.id);
        if (!old) return;
        const originalText = old.text.trim();
        const correctedText = caption.text.trim();
        if (!originalText || !correctedText || originalText === correctedText) return;
        if (originalText.replace(/\s+/g, ' ') === correctedText.replace(/\s+/g, ' ')) return;

        const duplicate = current.correctionEvents.some((event) =>
          event.projectId === projectClone.id
          && (event.sourceMediaFingerprint === sourceMediaFingerprint
            || (event.sourceMediaFingerprint === undefined && !projectClone.mediaAlignment))
          && event.captionId === caption.id
          && event.originalText === originalText
          && event.correctedText === correctedText,
        );
        if (duplicate) return;

        const suggestion = suggestCorrection(originalText, correctedText);
        created.push({
          id: nanoid(12),
          projectId: projectClone.id,
          projectTitle: projectClone.title,
          captionId: caption.id,
          startMs: caption.startMs,
          endMs: caption.endMs,
          originalText,
          correctedText,
          contextBefore: afterClone[index - 1]?.text,
          contextAfter: afterClone[index + 1]?.text,
          suggestionKind: suggestion.kind,
          suggestedVocabularyLine: suggestion.line,
          status: 'pending',
          createdAt: new Date().toISOString(),
          sourceTimingSource: old.timingSource,
          sourceMediaFingerprint,
          sourceTimingQuality: old.timingQuality,
          sourceConfidence: old.confidence,
          sourceTextModel: projectClone.transcript?.textModel,
          sourceEngineVersion: APP_VERSION,
        });
      });

      if (!created.length) return { save: false, result: { profile: current, created } };
      const next: AppProfile = {
        ...current,
        correctionEvents: [...current.correctionEvents, ...created].slice(-500),
      };
      return { next, result: (saved) => ({ profile: saved, created }) };
    });
  },

  async removeProjectCorrectionEvents(projectId: string) {
    return queueProfileMutation((current) => {
      const correctionEvents = current.correctionEvents.filter((event) => event.projectId !== projectId);
      if (correctionEvents.length === current.correctionEvents.length) return { save: false, result: undefined };
      return { next: { ...current, correctionEvents }, result: () => undefined };
    });
  },

  async actOnCorrection(id: string, action: 'remember-global' | 'add-project' | 'ignore', beforeDecision?: (event: CorrectionEvent) => Promise<void>) {
    return queueProfileMutation(async (current) => {
      const index = current.correctionEvents.findIndex((event) => event.id === id);
      if (index < 0) throw new Error('Correction event not found.');
      const event = current.correctionEvents[index];
      await beforeDecision?.(event);
      const now = new Date().toISOString();
      const nextEvents = [...current.correctionEvents];
      let nextVocabulary = current.defaultVocabulary;
      const nextRules = [...current.correctionRules];

      if (action === 'remember-global') {
        nextVocabulary = addVocabularyLine(nextVocabulary, event.suggestedVocabularyLine);
        const nextRule = ruleFromEvent(event);
        const ruleKey = `${nextRule.kind}:${nextRule.canonical.toLocaleLowerCase('en')}:${nextRule.aliases.join('|').toLocaleLowerCase('en')}`;
        const already = nextRules.some((rule) =>
          `${rule.kind}:${rule.canonical.toLocaleLowerCase('en')}:${rule.aliases.join('|').toLocaleLowerCase('en')}` === ruleKey,
        );
        if (!already) nextRules.push(nextRule);
        nextEvents[index] = { ...event, status: 'remembered-global', decidedAt: now };
      } else if (action === 'add-project') {
        nextEvents[index] = { ...event, status: 'added-project', decidedAt: now };
      } else {
        nextEvents[index] = { ...event, status: 'ignored', decidedAt: now };
      }

      const next: AppProfile = {
        ...current,
        defaultVocabulary: nextVocabulary,
        correctionRules: nextRules,
        correctionEvents: nextEvents,
      };
      const eventIndex = index;
      return {
        next,
        result: (saved) => ({
          profile: saved,
          event: saved.correctionEvents[eventIndex] || nextEvents[eventIndex],
        }),
      };
    });
  },

  addVocabularyLine,
};
