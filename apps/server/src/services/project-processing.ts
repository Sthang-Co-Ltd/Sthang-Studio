import path from 'node:path';
import fs from 'node:fs/promises';
import { nanoid } from 'nanoid';
import type {
  CaptionProject,
  CaptionSegment,
  QaProfileSettings,
  RegenerationApplyMode,
  RegenerationCandidateSummary,
  RegenerationDiffItem,
  RegenerationProposal,
  RegenerationRefinementInput,
  RegenerationStrategy,
  TranscriptionContext,
} from '@kcs/shared';
import { buildCaptionWordTimingForExactText, preserveManualCaptionWords, reconcileCaptionWordTiming, resolveCaptionWordTiming } from '@kcs/shared';
import { config } from '../config.js';
import { store } from './store.js';
import { profileStore } from './profile-store.js';
import { transcribeTextWithGemini, type GeminiTranscript, type GeminiTranscriptionGuidance } from './gemini.js';
import { alignTimingLocally, canReuseLocalTimingResult, localTimingCacheSettings } from './local-timing.js';
import { alignGeminiToTiming } from './alignment.js';
import { makeAudioChunk, removeWorkingDir } from './media.js';
import { ensureNormalizedAudio, readStageCache, stageSignature, writeStageCache } from './cache.js';
import { segmentTimedTokens } from './segmenter.js';
import { mergeVocabulary, normalizeTranscriptionContext, parseVocabulary } from './vocabulary.js';
import { levenshteinSimilarity, normalizeForMatch, normalizeKhmerDisplayText, tokenizeText } from './tokenizer.js';
import { offsetTokens, rebuildDiagnostics, replaceTimedRange, transcriptText } from './transcript.js';
import type { TimingResult } from './timing-types.js';
import { distributeCaptionWording, partitionCaptionRange, preserveCaptionLocks } from './caption-locks.js';
import { proposalStore, type StoredRegenerationProposal } from './proposal-store.js';
import { historyStore } from './history-store.js';
import type { ResolvedGeminiSettings } from './llm-settings.js';
import { resolveGenerationSettings } from './generation-settings.js';
import { settlePairWithPrimaryFollowup } from './pipeline-overlap.js';
import { assertRetainedTimingCanBeDerived } from './media-alignment.js';

export type ProgressReporter = (stage: string, progress: number, message: string) => Promise<void> | void;
interface CaptionJobControl {
  checkCancelled(): void;
  beforeCommit(): Promise<void> | void;
  contextAdmission?: ContextAdmission;
}

export interface ContextAdmission {
  saved?: TranscriptionContext;
  explicit: boolean;
}

type ExpectedMedia = Pick<CaptionProject['media'], 'filename' | 'size'>;

export class StaleProjectMediaError extends Error {
  constructor(message = 'This operation belongs to an older media version. Reload the project and try again.') {
    super(message);
    this.name = 'StaleProjectMediaError';
  }
}

export class StaleProjectRevisionError extends Error {
  constructor() {
    super('The saved captions changed. Download your edits, then reload the saved project to compare.');
    this.name = 'StaleProjectRevisionError';
  }
}

function matchesMedia(project: CaptionProject, expectedMedia: ExpectedMedia) {
  return project.media.filename === expectedMedia.filename && project.media.size === expectedMedia.size;
}

function uniqueVocabulary(...groups: Array<string[] | undefined>) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const group of groups) {
    for (const raw of group || []) {
      const line = String(raw || '').trim();
      if (!line) continue;
      const key = line.toLocaleLowerCase('en');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(line);
    }
  }
  return out;
}

async function processingContext(project: CaptionProject, value: unknown, admission?: ContextAdmission) {
  const profile = await profileStore.get();
  const requested = normalizeTranscriptionContext(value ?? project.transcriptionContext, profile.defaultVocabulary);
  const request = {
    description: requested.description,
    // Keep the active request glossary targeted. Explicit project/request terms
    // win over profile defaults; stored profile vocabulary can remain larger.
    vocabulary: mergeVocabulary([...requested.vocabulary, ...profile.defaultVocabulary]),
  };
  // Profile defaults are recognition hints. A queued request can publish only
  // an explicitly submitted form whose saved baseline it still owns.
  const canPublish = admission
    ? admission.explicit && JSON.stringify(admission.saved) === JSON.stringify(project.transcriptionContext)
    : value != null;
  const publication = canPublish ? requested : project.transcriptionContext;
  return { request, publication };
}

export async function resolveRequestedContext(project: CaptionProject, value: unknown): Promise<TranscriptionContext> {
  return (await processingContext(project, value)).request;
}

function currentCacheInfo(project: CaptionProject, normalized: Awaited<ReturnType<typeof ensureNormalizedAudio>>) {
  return {
    mediaFingerprint: normalized.fingerprint,
    normalizedAudioCached: true,
    normalizedAudioDurationMs: normalized.durationMs,
    normalizedAudioCachedAt: normalized.cachedAt,
    timingStageCachedAt: project.pipelineCache?.timingStageCachedAt,
    lastRangeRegeneratedAt: project.pipelineCache?.lastRangeRegeneratedAt,
  };
}

/** Publish generation-owned fields without reverting newer saved project choices. */
export async function commitTranscriptionResult(
  generated: CaptionProject,
  expectedMedia: ExpectedMedia,
  initialContext: CaptionProject['transcriptionContext'],
  control?: CaptionJobControl,
) {
  return store.withProjectWrite(generated.id, async (current, persist) => {
    if (!current) throw new Error('Project not found');
    if (!matchesMedia(current, expectedMedia)) {
      throw new StaleProjectMediaError('The media changed while caption generation was running. The older result was not applied.');
    }
    control?.checkCancelled();
    if (current.captions.length || current.transcript) {
      await historyStore.checkpoint(current, 'Before full regeneration', 'regeneration');
    }
    // A job may use a different request context. It can publish that context only
    // while the saved form still matches its exact starting value, including an
    // explicit empty description/glossary saved while generation was running.
    const contextUnchanged = JSON.stringify(current.transcriptionContext) === JSON.stringify(initialContext);
    const captions = preserveCaptionLocks(current.captions, generated.captions);
    await control?.beforeCommit();
    return persist({
      ...current,
      ...(contextUnchanged ? { transcriptionContext: generated.transcriptionContext } : {}),
      transcript: generated.transcript,
      captions,
      pipelineCache: generated.pipelineCache,
      engineVersion: generated.engineVersion,
      transcriptNeedsSync: generated.transcriptNeedsSync || captions !== generated.captions
        && captionsText(captions) !== captionsText(generated.captions),
      updatedAt: new Date().toISOString(),
    });
  });
}

export function hasLegacyTranscript(project: CaptionProject) {
  const transcript = project.transcript;
  return Boolean(transcript && (!transcript.tokens?.length || !transcript.timing || transcript.timing.engine === 'google-cloud-stt-v2'));
}

export async function transcribeProject(
  projectId: string,
  contextValue: unknown,
  force = false,
  progress: ProgressReporter = () => {},
  control?: CaptionJobControl,
) {
  const project = await store.get(projectId);
  if (!project) throw new Error('Project not found');
  // Older clients submitted a forced transcription for this same rebuild action.
  if (force && hasLegacyTranscript(project)) return rebuildProjectTiming(projectId, project.updatedAt, progress, control);
  const expectedMedia = { filename: project.media.filename, size: project.media.size };
  const initialContext = structuredClone(project.transcriptionContext);

  await progress('audio', 8, 'Preparing normalized audio…');
  const normalized = await ensureNormalizedAudio(project);
  const { request: context, publication } = await processingContext(project, contextValue, control?.contextAdmission);
  project.transcriptionContext = publication;
  project.pipelineCache = currentCacheInfo(project, normalized);

  await progress('transcription', 22, 'Transcribing Khmer text with Gemini…');
  const llm = await resolveGenerationSettings(project.generationModel);
  if (!llm.configured) {
    throw new Error('Connect Gemini in Settings → AI connection before generating captions.');
  }
  // Gemini owns a credential- and language-bound checkpoint for this job only.
  const gemini = await transcribeTextWithGemini(normalized.outputPath, context, undefined, llm, control?.checkCancelled);

  await progress('alignment', 52, 'Force-aligning exact words with local Khmer timing…');
  const timingSignature = stageSignature({
    // v5 binds the stage cache to the full local-timing settings (device,
    // compute type, beam size, VAD, KFA/Whisper flags) and selected audio track.
    version: 5,
    mediaFingerprint: normalized.fingerprint,
    audioOrdinal: normalized.audioOrdinal ?? 0,
    alignmentText: gemini.alignmentText,
    timingSettings: localTimingCacheSettings(),
  });
  const rawCachedTiming = force ? null : await readStageCache<TimingResult>(project.id, 'timing', timingSignature);
  const cachedTiming = rawCachedTiming && canReuseLocalTimingResult(rawCachedTiming.value) ? rawCachedTiming : null;
  const timing = cachedTiming?.value || await alignTimingLocally(normalized.outputPath, normalized.dir, gemini.alignmentText);
  if (cachedTiming) {
    await progress('alignment', 74, 'Resumed from saved local timing checkpoint.');
    project.pipelineCache.timingStageCachedAt = cachedTiming.createdAt;
  } else if (canReuseLocalTimingResult(timing)) {
    const saved = await writeStageCache(project.id, 'timing', timingSignature, timing);
    project.pipelineCache.timingStageCachedAt = saved?.createdAt;
  } else {
    project.pipelineCache.timingStageCachedAt = undefined;
  }

  await progress('grouping', 82, 'Combining wording, timing and reviewed locks…');
  const aligned = alignGeminiToTiming(gemini.fullText, timing, normalized.durationMs, parseVocabulary(context.vocabulary));
  const naturalSegments = segmentTimedTokens(aligned.tokens, {
    mode: 'single-line',
    protectedPhrases: gemini.vocabularyTerms,
  });
  project.transcript = {
    language: gemini.language,
    fullText: transcriptText(aligned.tokens),
    textModel: gemini.textModel,
    textModelFallback: gemini.fallbackUsed,
    nativeVocabularyBias: gemini.nativeVocabularyBias,
    contextMode: gemini.contextMode,
    descriptionHintsUsed: gemini.descriptionHintsUsed,
    vocabularyTerms: gemini.vocabularyTerms,
    tokens: aligned.tokens,
    segments: naturalSegments,
    timing: aligned.diagnostics,
  };
  project.captions = segmentTimedTokens(aligned.tokens, {
    mode: project.mode,
    protectedPhrases: gemini.vocabularyTerms,
  });
  project.engineVersion = '0.7.10';
  project.transcriptNeedsSync = false;
  project.updatedAt = new Date().toISOString();
  const saved = await commitTranscriptionResult(project, expectedMedia, initialContext, control);
  await progress('complete', 100, 'Captions are ready for review.');
  return saved;
}

/** Align the complete saved wording once, retaining each editor row and its locks. */
export async function rebuildProjectTiming(projectId: string, expectedRevision: string, progress: ProgressReporter, control?: CaptionJobControl) {
  const project = await store.get(projectId);
  if (!project || project.updatedAt !== expectedRevision) throw new StaleProjectRevisionError();
  const previousTranscript = project.transcript;
  if (!previousTranscript || !project.captions.length) throw new Error('Save captions before rebuilding their timing.');
  control?.checkCancelled();
  const rows = project.captions.map(caption => tokenizeText(caption.text));
  const text = project.captions.filter((_, index) => rows[index].length).map(caption => caption.text).join('\n');
  if (!text) throw new Error('There are no saved words to align.');
  await progress('audio', 8, 'Preparing normalized audio…');
  const normalized = await ensureNormalizedAudio(project);
  await progress('alignment', 45, 'Aligning your saved caption wording locally…');
  control?.checkCancelled();
  const timing = await alignTimingLocally(normalized.outputPath, normalized.dir, text, project.id);
  control?.checkCancelled();
  const { tokens, diagnostics } = alignGeminiToTiming(text, timing, normalized.durationMs, parseVocabulary(project.transcriptionContext?.vocabulary));
  let offset = 0;
  const measuredRows = project.captions.map((_, index) => {
    const row = rows[index];
    const measured = tokens.slice(offset, offset + row.length);
    offset += row.length;
    for (const [i, token] of row.entries()) {
      // Whole-transcript tokenization can attach punctuation across a cue
      // boundary. Only map the same lexical word back onto its saved row.
      if (!measured[i] || (token.text !== measured[i].text && normalizeForMatch(token.text) !== normalizeForMatch(measured[i].text))) {
        throw new Error('Local timing could not match the saved caption boundaries. Your captions were kept.');
      }
      measured[i].text = token.text;
    }
    if (measured.length && !project.captions[index].timingLocked && measured.at(-1)!.endMs <= measured[0].startMs) {
      throw new Error('Local timing could not measure a saved caption. Your captions were kept.');
    }
    return measured;
  });
  if (offset !== tokens.length) throw new Error('Local timing could not match every saved word. Your captions were kept.');
  const original = project.captions;
  const originallyOverlapped = (a: number, b: number) => original[a].startMs < original[b].endMs && original[b].startMs < original[a].endMs;
  const spansOverlap = (a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }) => a.startMs < b.endMs && b.startMs < a.endMs;
  const fixed = original.map((caption, index) => !measuredRows[index].length || Boolean(caption.timingLocked));
  const candidates = original.map((caption, index) => fixed[index]
    ? { startMs: caption.startMs, endMs: caption.endMs, clamped: false }
    : { startMs: measuredRows[index][0].startMs, endMs: measuredRows[index].at(-1)!.endMs, clamped: false });
  // Never let a rebuilt unlocked caption encroach into a timing-locked
  // neighbor or introduce an overlap between previously separated cues.
  const keepOriginal = (index: number) => {
    fixed[index] = true;
    candidates[index] = { startMs: original[index].startMs, endMs: original[index].endMs, clamped: false };
  };
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < original.length; i++) {
      if (fixed[i]) continue;
      let lowerBound = 0;
      let upperBound = Number.POSITIVE_INFINITY;
      for (let j = 0; j < original.length; j++) {
        if (i === j || !fixed[j] || originallyOverlapped(i, j)) continue;
        if (original[j].endMs <= original[i].startMs) lowerBound = Math.max(lowerBound, original[j].endMs);
        else if (original[j].startMs >= original[i].endMs) upperBound = Math.min(upperBound, original[j].startMs);
      }
      const measuredStart = measuredRows[i][0].startMs;
      const measuredEnd = measuredRows[i].at(-1)!.endMs;
      const startMs = Math.max(lowerBound, measuredStart);
      const endMs = Math.min(upperBound, measuredEnd);
      const clamped = startMs !== measuredStart || endMs !== measuredEnd;
      const minViableMs = Math.min(40, Math.max(1, original[i].endMs - original[i].startMs), Math.max(1, measuredEnd - measuredStart));
      const manualWords = original[i].wordTiming?.words?.filter(word => word.source === 'manual' && word.startMs !== null && word.endMs !== null) ?? [];
      const clampedBreaksManual = clamped && manualWords.some(word => word.startMs! < startMs || word.endMs! > endMs);
      if (endMs <= startMs || (clamped && endMs - startMs < minViableMs) || clampedBreaksManual) {
        keepOriginal(i);
        changed = true;
        continue;
      }
      candidates[i] = { startMs, endMs, clamped };
    }
    if (changed) continue;
    for (let a = 0; a < original.length; a++) {
      if (fixed[a]) continue;
      for (let b = a + 1; b < original.length; b++) {
        if (fixed[b] || originallyOverlapped(a, b) || !spansOverlap(candidates[a], candidates[b])) continue;
        keepOriginal(a);
        keepOriginal(b);
        changed = true;
        break;
      }
      if (changed) break;
    }
  }
  const captions = original.map((caption, index) => {
    const measured = measuredRows[index];
    if (fixed[index]) return caption;
    const { startMs, endMs, clamped } = candidates[index];
    const alignedTokens = clamped
      ? measured.map((token) => {
        const clampedStart = Math.max(startMs, Math.min(endMs, token.startMs));
        const clampedEnd = Math.max(clampedStart, Math.min(endMs, token.endMs));
        return clampedStart === token.startMs && clampedEnd === token.endMs
          ? token
          : { ...token, startMs: clampedStart, endMs: clampedEnd };
      })
      : measured;
    const estimated = alignedTokens.some(token => token.timingSource === 'interpolated' || token.endMs <= token.startMs);
    const split = alignedTokens.some(token => token.timingSource === 'stt-split');
    const rawQuality = estimated || alignedTokens.some(token => (token.alignmentScore ?? 1) < 0.48) ? 'low'
      : split || alignedTokens.some(token => (token.alignmentScore ?? 1) < 0.7 || (token.confidence ?? 1) < 0.6) ? 'medium' : 'high';
    const next: CaptionSegment = { ...caption, startMs, endMs, confidence: undefined,
      approved: startMs === caption.startMs && endMs === caption.endMs && caption.approved,
      timingSource: estimated ? 'interpolated' : split ? 'stt-split' : 'stt',
      timingQuality: clamped && rawQuality === 'high' ? 'medium' : rawQuality };
    const track = buildCaptionWordTimingForExactText(next, alignedTokens);
    next.wordTiming = track && preserveManualCaptionWords(caption, track);
    if (caption.wordTiming?.words?.some(word => word.source === 'manual') && (!next.wordTiming || resolveCaptionWordTiming(next).state === 'stale')) {
      throw new Error('Local timing could not preserve manually timed words. Your captions were kept.');
    }
    return next;
  });
  const fullText = captions.map(caption => caption.text).join('\n');
  const transcript = { language: previousTranscript.language, textModel: 'Saved caption wording',
    fullText, tokens, segments: segmentTimedTokens(tokens, { mode: 'single-line' }), timing: diagnostics };
  const compact = (value: string) => value.normalize('NFC').replace(/\s/gu, '');
  return store.withProjectWrite(projectId, async (current, persist) => {
    if (!current || !matchesMedia(current, project.media) || current.updatedAt !== expectedRevision) throw new StaleProjectRevisionError();
    control?.checkCancelled();
    await historyStore.checkpoint(current, 'Before rebuilding local timing', 'timing-fix');
    await control?.beforeCommit();
    return persist({ ...current, captions, transcript, pipelineCache: currentCacheInfo(current, normalized),
      transcriptNeedsSync: compact(fullText) !== compact(transcriptText(tokens)),
      engineVersion: '0.7.10', updatedAt: new Date().toISOString() });
  });
}

function center(caption: CaptionSegment) {
  return (caption.startMs + caption.endMs) / 2;
}

function overlapMs(a: CaptionSegment, b: CaptionSegment) {
  return Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));
}

function buildDiff(original: CaptionSegment[], proposed: CaptionSegment[]) {
  const unused = new Set(original.map((caption) => caption.id));
  const changes: RegenerationDiffItem[] = [];
  let unchangedCount = 0;

  for (const next of proposed) {
    let match: CaptionSegment | undefined;
    let best = Number.NEGATIVE_INFINITY;
    for (const current of original) {
      if (!unused.has(current.id)) continue;
      const overlap = overlapMs(current, next);
      const score = overlap > 0 ? overlap + 100000 : -Math.abs(center(current) - center(next));
      if (score > best) { best = score; match = current; }
    }
    if (match) unused.delete(match.id);
    const beforeText = match?.text || '';
    const afterText = next.text;
    const beforeStartMs = match?.startMs ?? next.startMs;
    const beforeEndMs = match?.endMs ?? next.startMs;
    const textChanged = normalizeKhmerDisplayText(beforeText) !== normalizeKhmerDisplayText(afterText);
    const timingDeltaMs = Math.max(Math.abs(beforeStartMs - next.startMs), Math.abs(beforeEndMs - next.endMs));
    const timingChanged = timingDeltaMs > 40;
    if (!textChanged && !timingChanged) { unchangedCount += 1; continue; }
    changes.push({
      id: nanoid(10),
      startMs: Math.min(beforeStartMs, next.startMs),
      endMs: Math.max(beforeEndMs, next.endMs),
      beforeText,
      afterText,
      beforeStartMs,
      beforeEndMs,
      afterStartMs: next.startMs,
      afterEndMs: next.endMs,
      textChanged,
      timingChanged,
      timingDeltaMs,
      confidence: next.timingQuality === 'high' ? 'high' : next.timingQuality === 'low' ? 'low' : 'medium',
      protectedByLock: Boolean(match?.textLocked || match?.timingLocked || next.textLocked || next.timingLocked),
    });
  }

  for (const current of original) {
    if (!unused.has(current.id)) continue;
    changes.push({
      id: nanoid(10),
      startMs: current.startMs,
      endMs: current.endMs,
      beforeText: current.text,
      afterText: '',
      beforeStartMs: current.startMs,
      beforeEndMs: current.endMs,
      afterStartMs: current.startMs,
      afterEndMs: current.startMs,
      textChanged: true,
      timingChanged: true,
      timingDeltaMs: current.endMs - current.startMs,
      confidence: 'medium',
      protectedByLock: Boolean(current.textLocked || current.timingLocked),
    });
  }

  return { changes, unchangedCount };
}

interface ProposalCandidate {
  id: string;
  label: string;
  gemini: GeminiTranscript;
  aligned: ReturnType<typeof alignGeminiToTiming>;
  advisoryScore: number;
}

interface GeminiCandidateDraft {
  label: string;
  gemini: GeminiTranscript;
}

interface ProposalBuildOptions {
  strategy: RegenerationStrategy;
  parent?: StoredRegenerationProposal & { requestContext?: TranscriptionContext };
  accuracyHint?: string;
  editedText?: string;
  useProposalAsBaseline?: boolean;
}

function captionsText(captions: CaptionSegment[]) {
  return normalizeKhmerDisplayText(captions.map((caption) => caption.text).filter(Boolean).join(' ')).trim();
}

function candidateAdvisoryScore(
  aligned: ReturnType<typeof alignGeminiToTiming>,
  candidateText: string,
  acceptedBaselineText?: string,
  acousticWords: ReadonlyArray<{ confidence?: number }> = aligned.tokens,
) {
  const diagnostics = aligned.diagnostics;
  const lowRatio = diagnostics.totalTokens
    ? diagnostics.lowConfidenceTokens / diagnostics.totalTokens
    : 1;
  const confidences = acousticWords.flatMap(({ confidence }) => typeof confidence === 'number' && Number.isFinite(confidence)
    ? [Math.max(0, Math.min(1, confidence))] : []);
  const alignment = diagnostics.alignmentCoverage * 0.55
    + diagnostics.meanAlignmentScore * 0.35
    + Math.max(0, 1 - lowRatio) * 0.10;
  // KFA path scores help compare two takes without claiming calibrated word probabilities.
  const acoustic = confidences.length
    ? alignment * 0.8 + 0.2 * confidences.reduce((sum, confidence) => sum + confidence, 0) / confidences.length
    : alignment;
  if (!acceptedBaselineText?.trim()) return acoustic;
  const continuity = levenshteinSimilarity(
    normalizeForMatch(candidateText),
    normalizeForMatch(acceptedBaselineText),
  );
  // Accepted continuity is useful evidence but never outweighs poor acoustic alignment.
  return acoustic * 0.92 + continuity * 0.08;
}

function candidateSummary(candidate: ProposalCandidate, selected: boolean): RegenerationCandidateSummary {
  const diagnostics = candidate.aligned.diagnostics;
  return {
    id: candidate.id,
    label: candidate.label,
    text: candidate.gemini.fullText,
    selected,
    model: candidate.gemini.textModel,
    alignmentCoverage: diagnostics.alignmentCoverage,
    meanAlignmentScore: diagnostics.meanAlignmentScore,
    lowConfidenceTokens: diagnostics.lowConfidenceTokens,
    totalTokens: diagnostics.totalTokens,
    advisoryScore: candidate.advisoryScore,
  };
}

async function transcribeGeminiCandidate(
  chunkPath: string,
  context: TranscriptionContext,
  guidance: GeminiTranscriptionGuidance,
  label: string,
  llm: ResolvedGeminiSettings,
  checkCancelled?: () => void,
): Promise<GeminiCandidateDraft> {
  return {
    label,
    gemini: await transcribeTextWithGemini(chunkPath, context, guidance, llm, checkCancelled),
  };
}

async function alignGeminiCandidate(
  draft: GeminiCandidateDraft,
  chunkPath: string,
  candidateDir: string,
  chunkDuration: number,
  context: TranscriptionContext,
  acceptedBaselineText?: string,
): Promise<ProposalCandidate> {
  await fs.mkdir(candidateDir, { recursive: true });
  const timing = await alignTimingLocally(chunkPath, candidateDir, draft.gemini.alignmentText);
  const aligned = alignGeminiToTiming(draft.gemini.fullText, timing, chunkDuration, parseVocabulary(context.vocabulary));
  return {
    id: nanoid(8),
    label: draft.label,
    gemini: draft.gemini,
    aligned,
    advisoryScore: candidateAdvisoryScore(aligned, draft.gemini.fullText, acceptedBaselineText, timing.words),
  };
}

async function generateGeminiCandidate(
  chunkPath: string,
  candidateDir: string,
  chunkDuration: number,
  context: TranscriptionContext,
  guidance: GeminiTranscriptionGuidance,
  label: string,
  llm: ResolvedGeminiSettings,
  acceptedBaselineText?: string,
  checkCancelled?: () => void,
): Promise<ProposalCandidate> {
  const draft = await transcribeGeminiCandidate(chunkPath, context, guidance, label, llm, checkCancelled);
  return alignGeminiCandidate(draft, chunkPath, candidateDir, chunkDuration, context, acceptedBaselineText);
}

async function generateManualCandidate(
  chunkPath: string,
  candidateDir: string,
  chunkDuration: number,
  context: TranscriptionContext,
  exactText: string,
  project: CaptionProject,
): Promise<ProposalCandidate> {
  await fs.mkdir(candidateDir, { recursive: true });
  const fullText = normalizeKhmerDisplayText(exactText).trim();
  if (!fullText) throw new Error('Type the exact wording you want before choosing Realign exact wording.');
  const timing = await alignTimingLocally(chunkPath, candidateDir, fullText);
  const aligned = alignGeminiToTiming(fullText, timing, chunkDuration, parseVocabulary(context.vocabulary));
  const gemini: GeminiTranscript = {
    language: project.transcript?.language || 'km-KH',
    fullText,
    alignmentText: fullText,
    textModel: 'manual exact wording',
    fallbackUsed: false,
    attempts: 0,
    nativeVocabularyBias: false,
    contextMode: 'full',
    descriptionHintsUsed: 0,
    vocabularyTerms: parseVocabulary(context.vocabulary).map((entry) => entry.canonical),
  };
  return {
    id: nanoid(8),
    label: 'Your exact wording',
    gemini,
    aligned,
    advisoryScore: candidateAdvisoryScore(aligned, fullText, fullText),
  };
}

export function proposalStateKey(project: CaptionProject) {
  return stageSignature([project.media, project.captions, project.transcript, project.transcriptNeedsSync,
    project.mode, project.transcriptionContext, project.mediaAlignment]);
}

export function proposalMatchesProject(proposal: StoredRegenerationProposal & { sourceStateKey?: string }, project: CaptionProject) {
  return proposal.sourceStateKey ? proposal.sourceStateKey === proposalStateKey(project) : proposal.sourceUpdatedAt === project.updatedAt;
}

async function buildRangeRegenerationProposal(
  project: CaptionProject,
  requestedStart: number,
  requestedEnd: number,
  contextValue: unknown,
  options: ProposalBuildOptions,
  progress: ProgressReporter,
  control?: CaptionJobControl,
) {
  if (!project.transcript?.tokens?.length || !project.transcript.timing) {
    throw new Error('Generate the full transcript before regenerating a selected range.');
  }
  if (options.parent && !proposalMatchesProject(options.parent, project)) {
    throw new Error('The project changed after this proposal was created. Open a fresh regeneration preview so newer edits stay safe.');
  }

  const rawStart = Math.max(0, Math.round(Number(requestedStart)));
  const rawEnd = Math.max(rawStart + 200, Math.round(Number(requestedEnd)));
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) throw new Error('A valid selected time range is required.');

  const workDir = path.join(config.workingDir, `${project.id}-proposal-${nanoid(6)}`);
  try {
    await progress('audio', 8, 'Preparing the selected audio region…');
    const normalized = await ensureNormalizedAudio(project);
    const startMs = Math.min(rawStart, Math.max(0, normalized.durationMs - 200));
    const endMs = Math.min(normalized.durationMs, rawEnd);
    const { inside: originalRange, outside } = partitionCaptionRange(project.captions, project.transcript.tokens, startMs, endMs);
    // Gemini benefits from surrounding context, but exact-text forced alignment
    // should not be stretched across unrelated speech before/after the range.
    const contextPaddingMs = options.strategy === 'manual-realign'
      ? Math.min(100, config.rangeContextPaddingMs)
      : config.rangeContextPaddingMs;
    const chunkStart = Math.max(0, startMs - contextPaddingMs);
    const chunkEnd = Math.min(normalized.durationMs, endMs + contextPaddingMs);
    const chunkDuration = Math.max(300, chunkEnd - chunkStart);
    const chunkPath = path.join(workDir, 'selected-range.wav');
    await makeAudioChunk(normalized.outputPath, chunkPath, chunkStart, chunkDuration);

    const { request: context, publication } = await processingContext(project, contextValue, control?.contextAdmission);
    const parentText = options.parent ? captionsText(options.parent.summary.proposedCaptions) : '';
    const acceptedBaselineText = options.useProposalAsBaseline
      ? normalizeKhmerDisplayText(options.editedText?.trim() || parentText).trim()
      : undefined;
    const passNumber = Math.max(1, (options.parent?.summary.passNumber || 0) + 1);
    const guidanceBase: GeminiTranscriptionGuidance = {
      acceptedBaselineText,
      previousProposalText: parentText || undefined,
      accuracyHint: options.accuracyHint?.trim() || undefined,
      passNumber,
      rangeDurationMs: endMs - startMs,
    };

    const llm = options.strategy === 'manual-realign' ? undefined : await resolveGenerationSettings(project.generationModel);
    const candidates: ProposalCandidate[] = [];
    if (options.strategy === 'manual-realign') {
      await progress('alignment', 35, 'Force-aligning your exact wording locally—Gemini is not being called…');
      candidates.push(await generateManualCandidate(
        chunkPath,
        path.join(workDir, 'manual'),
        chunkDuration,
        context,
        options.editedText || '',
        project,
      ));
    } else if (options.strategy === 'deep-verify') {
      await progress('transcription', 20, 'Deep verification: listening two ways in parallel…');
      const specs: Array<{ guidance: GeminiTranscriptionGuidance; label: string }> = [
        { guidance: { ...guidanceBase, variant: 'acoustic' }, label: 'Strict acoustic pass' },
        { guidance: { ...guidanceBase, variant: 'contextual' }, label: 'Context-aware pass' },
      ];
      const draftPromises = specs.map((spec) =>
        transcribeGeminiCandidate(chunkPath, context, spec.guidance, spec.label, llm!, control?.checkCancelled));
      const overlap = await settlePairWithPrimaryFollowup(
        draftPromises[0],
        draftPromises[1],
        (draft) => alignGeminiCandidate(
          draft,
          chunkPath,
          path.join(workDir, 'candidate-verify-0'),
          chunkDuration,
          context,
          acceptedBaselineText,
        ),
      );
      const settled = overlap.tasks;
      const drafts = settled.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
      if (!drafts.length) throw new Error('Both Deep Verify listens failed. Try again from Activity.');

      await progress('alignment', 55, drafts.length === 2 ? 'Comparing independent listens with local timing evidence…' : 'Aligning the available listen…');
      const groups = new Map<string, GeminiCandidateDraft[]>();
      for (const draft of drafts) {
        const key = normalizeForMatch(draft.gemini.fullText) || draft.gemini.fullText.trim();
        const group = groups.get(key) || [];
        group.push(draft);
        groups.set(key, group);
      }

      let groupIndex = 0;
      for (const group of groups.values()) {
        let aligned: ProposalCandidate;
        if (settled[0].status === 'fulfilled' && group[0] === settled[0].value) {
          if (overlap.primaryFollowup.status === 'rejected') throw overlap.primaryFollowup.reason;
          aligned = overlap.primaryFollowup.value;
        } else {
          aligned = await alignGeminiCandidate(
            group[0],
            chunkPath,
            path.join(workDir, `candidate-verify-${groupIndex}`),
            chunkDuration,
            context,
            acceptedBaselineText,
          );
        }
        candidates.push(aligned);
        // If both independent listens returned effectively the same wording, keep
        // both evidence labels but do not run the local acoustic alignment twice.
        for (const duplicate of group.slice(1)) {
          candidates.push({
            ...aligned,
            id: nanoid(8),
            label: duplicate.label,
            gemini: duplicate.gemini,
          });
        }
        groupIndex += 1;
      }
    } else {
      await progress('transcription', 26, options.strategy === 'alternative'
        ? 'Listening again for a genuinely different take…'
        : 'Generating a replacement transcript without touching your current captions…');
      candidates.push(await generateGeminiCandidate(
        chunkPath,
        path.join(workDir, 'candidate-main'),
        chunkDuration,
        context,
        { ...guidanceBase, variant: options.strategy === 'alternative' ? 'alternative' : 'standard' },
        options.strategy === 'alternative' ? 'Alternative take' : 'Initial proposal',
        llm!,
        acceptedBaselineText,
        control?.checkCancelled,
      ));
    }

    await progress('alignment', options.strategy === 'deep-verify' ? 72 : 58, 'Comparing local alignment evidence…');
    candidates.sort((a, b) => b.advisoryScore - a.advisoryScore);
    const selected = candidates[0]!;
    const absoluteTokens = offsetTokens(selected.aligned.tokens, chunkStart, normalized.durationMs);
    const replaced = replaceTimedRange(project.transcript.tokens, absoluteTokens, startMs, endMs);

    await progress('diff', 82, 'Building a live before/after review…');
    const vocabularyTerms = uniqueVocabulary(project.transcript.vocabularyTerms, selected.gemini.vocabularyTerms);
    const generatedRange = segmentTimedTokens(replaced.inserted, {
      mode: project.mode,
      protectedPhrases: vocabularyTerms,
    });
    const proposedRange = preserveCaptionLocks(originalRange, generatedRange);
    const proposedCaptions = [...outside, ...proposedRange].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    const proposedTranscript = {
      ...project.transcript,
      language: selected.gemini.language || project.transcript.language,
      fullText: transcriptText(replaced.tokens),
      textModel: selected.gemini.textModel,
      textModelFallback: selected.gemini.fallbackUsed,
      nativeVocabularyBias: selected.gemini.nativeVocabularyBias,
      contextMode: selected.gemini.contextMode,
      descriptionHintsUsed: selected.gemini.descriptionHintsUsed,
      vocabularyTerms,
      tokens: replaced.tokens,
      segments: segmentTimedTokens(replaced.tokens, { mode: 'single-line', protectedPhrases: vocabularyTerms }),
      // Timing diagnostics describe the complete transcript, not the selected
      // excerpt. Partial replacement must not enable the full local workflow.
      timing: rebuildDiagnostics(replaced.tokens, project.transcript.timing, normalized.durationMs,
        startMs === 0 && endMs === normalized.durationMs ? selected.aligned.diagnostics : undefined),
    };
    const { changes, unchangedCount } = buildDiff(originalRange, proposedRange);
    const now = new Date();
    const summary: RegenerationProposal = {
      id: nanoid(14),
      projectId: project.id,
      projectTitle: project.title,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 6 * 60 * 60 * 1000).toISOString(),
      startMs,
      endMs,
      lockedCaptionsPreserved: originalRange.filter((caption) => caption.textLocked || caption.timingLocked).length,
      unchangedCount,
      changes,
      currentCaptions: originalRange,
      proposedCaptions: proposedRange,
      passNumber,
      strategy: options.strategy,
      parentProposalId: options.parent?.summary.id,
      acceptedBaselineText,
      accuracyHint: options.accuracyHint?.trim() || undefined,
      candidates: candidates.map((candidate) => candidateSummary(candidate, candidate.id === selected.id)),
      selectedCandidateReason: candidates.length > 1
        ? 'Selected using local alignment coverage, alignment score, low-confidence rate, and a small continuity bonus for user-accepted wording. This ranking is advisory—not proof of semantic correctness.'
        : options.strategy === 'deep-verify'
          ? 'Only 1 of 2 Deep Verify listens succeeded. No two-pass comparison took place.'
          : options.strategy === 'manual-realign'
            ? 'Your exact wording was preserved and only its timing was aligned locally.'
            : undefined,
    };
    const stored = {
      summary,
      sourceUpdatedAt: project.updatedAt,
      sourceStateKey: proposalStateKey(project),
      originalCaptions: project.captions,
      proposedCaptions,
      proposedTokens: replaced.tokens,
      proposedTranscript,
      proposedTiming: proposedTranscript.timing!,
      requestContext: context,
      context: options.parent ? options.parent.context : publication,
    };
    await control?.beforeCommit();
    await proposalStore.save(stored);
    await progress('complete', 100, 'Regeneration proposal is ready for live A/B review.');
    return summary;
  } finally {
    await removeWorkingDir(workDir).catch(() => {});
  }
}

export async function createRangeRegenerationProposal(
  projectId: string,
  requestedStart: number,
  requestedEnd: number,
  contextValue: unknown,
  progress: ProgressReporter = () => {},
  control?: CaptionJobControl,
) {
  const project = await store.get(projectId);
  if (!project) throw new Error('Project not found');
  return buildRangeRegenerationProposal(
    project,
    requestedStart,
    requestedEnd,
    contextValue,
    { strategy: 'standard' },
    progress,
    control,
  );
}

export async function refineRegenerationProposal(
  projectId: string,
  proposalId: string,
  input: RegenerationRefinementInput,
  progress: ProgressReporter = () => {},
  control?: CaptionJobControl,
) {
  const project = await store.get(projectId);
  if (!project) throw new Error('Project not found');
  const parent: ProposalBuildOptions['parent'] | null = await proposalStore.get(proposalId);
  if (!parent || parent.summary.projectId !== project.id) throw new Error('The proposal expired or could not be found. Generate a fresh preview.');
  if (!['alternative', 'deep-verify', 'manual-realign'].includes(input.strategy)) throw new Error('Unsupported refinement strategy.');
  return buildRangeRegenerationProposal(
    project,
    parent.summary.startMs,
    parent.summary.endMs,
    parent.requestContext ?? parent.context,
    {
      strategy: input.strategy,
      parent,
      accuracyHint: input.accuracyHint,
      editedText: input.editedText,
      useProposalAsBaseline: input.useProposalAsBaseline,
    },
    progress,
    control,
  );
}

export async function applyRegenerationProposal(
  projectId: string,
  proposalId: string,
  mode: RegenerationApplyMode,
  editedText?: string,
) {
  return store.withProjectWrite(projectId, async (project, persist) => {
    if (!project) throw new Error('Project not found');
    const proposal = await proposalStore.get(proposalId);
    if (!proposal || proposal.summary.projectId !== project.id) throw new Error('Regeneration proposal expired or was not found.');
    if (mode === 'reject') {
      await proposalStore.remove(proposalId);
      return project;
    }
    if (!proposalMatchesProject(proposal, project)) {
      throw new Error('The project changed after this preview was created. Generate a fresh preview so newer edits are not overwritten.');
    }

    const { startMs, endMs } = proposal.summary;
    const { inside: originalRange, outside } = partitionCaptionRange(project.captions, project.transcript?.tokens ?? [], startMs, endMs);
    const proposedRange = proposal.summary.proposedCaptions;
    let acceptedRange: CaptionSegment[];
    let transcript = project.transcript;
    let transcriptNeedsSync = true;
    const normalizedEditedText = normalizeKhmerDisplayText(editedText || '').trim();

    if (mode === 'all') {
      acceptedRange = proposedRange;
      transcript = proposal.proposedTranscript;
      transcriptNeedsSync = Boolean(project.transcriptNeedsSync);
      if (normalizedEditedText && normalizedEditedText !== captionsText(proposedRange)) {
        acceptedRange = distributeCaptionWording(normalizedEditedText, proposedRange);
        transcriptNeedsSync = true;
      }
    } else if (mode === 'text-only') {
      const sourceText = normalizedEditedText || captionsText(proposedRange);
      acceptedRange = distributeCaptionWording(sourceText, originalRange.length ? originalRange : proposedRange);
    } else {
      // Proposed slots already carry lock identities. Reconcile evidence from
      // the original caption only, never a proposed transcript's word track.
      const editable = originalRange.filter((cue) => !cue.textLocked && !cue.timingLocked);
      let index = 0;
      const slots = proposedRange.map((slot) => {
        const original = slot.textLocked || slot.timingLocked
          ? originalRange.find((cue) => cue.id === slot.id) : editable[index++];
        return original
          ? reconcileCaptionWordTiming(original, { ...original, startMs: slot.startMs, endMs: slot.endMs })
          : { ...slot, text: '', wordTiming: undefined, approved: false };
      });
      acceptedRange = distributeCaptionWording(captionsText(originalRange), slots);
    }

    const captions = [...outside, ...acceptedRange].sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    if (mode === 'all' && transcript && captionsText(captions) !== normalizeKhmerDisplayText(transcript.fullText)) transcriptNeedsSync = true;
    const now = new Date().toISOString();
    await historyStore.checkpoint(project, `Before applying regeneration (${mode})`, 'regeneration');
    const saved = await persist({
      ...project, captions, transcript, transcriptNeedsSync, transcriptionContext: proposal.context,
      pipelineCache: { ...project.pipelineCache, lastRangeRegeneratedAt: now } as CaptionProject['pipelineCache'],
      engineVersion: '0.7.10', updatedAt: now,
    });
    await proposalStore.remove(proposalId);
    return saved;
  });
}

function nearestTokenBoundary(tokens: NonNullable<CaptionProject['transcript']>['tokens'], value: number, tolerance: number, edge: 'start' | 'end') {
  if (!tokens?.length) return value;
  let nearest = value;
  let distance = tolerance + 1;
  for (const token of tokens) {
    const candidate = edge === 'start' ? token.startMs : token.endMs;
    const d = Math.abs(candidate - value);
    if (d < distance) { distance = d; nearest = candidate; }
  }
  return distance <= tolerance ? nearest : value;
}

export async function postprocessProjectTiming(projectId: string, settings: QaProfileSettings, expectedMedia: ExpectedMedia, expectedUpdatedAt: string) {
  return store.withProjectWrite(projectId, async (project, persist) => {
    if (!project) throw new Error('Project not found');
    if (!matchesMedia(project, expectedMedia)) throw new StaleProjectMediaError();
    if (project.updatedAt !== expectedUpdatedAt) throw new StaleProjectRevisionError();
    assertRetainedTimingCanBeDerived(project);
    if (!project.captions.length) throw new Error('There are no captions to process.');
    await historyStore.checkpoint(project, `Before timing cleanup: ${settings.name}`, 'timing-fix');
    const tokens = project.transcript?.tokens;
    const mediaLimit = project.transcript?.timing?.audioDurationMs ?? Number.POSITIVE_INFINITY;
    const captions = project.captions.map((caption) => ({ ...caption })).sort((a, b) => a.startMs - b.startMs);

    for (let index = 0; index < captions.length; index += 1) {
      const caption = captions[index];
      if (caption.timingLocked) continue;
      const beforeCaption = structuredClone(caption);
      let start = nearestTokenBoundary(tokens, caption.startMs, settings.snapToleranceMs, 'start');
      let end = nearestTokenBoundary(tokens, caption.endMs, settings.snapToleranceMs, 'end');
      const previous = captions[index - 1];
      const next = captions[index + 1];
      const previousLimit = previous ? previous.endMs + settings.minGapMs : 0;
      const nextLimit = Math.min(next ? next.startMs - settings.minGapMs : mediaLimit, mediaLimit);

      // When locked/overlapping neighbours leave no legal room, do not invent a
      // new overlap. Preserve the current caption and let QA explain the conflict.
      if (nextLimit <= previousLimit + 40) continue;

      start = Math.max(previousLimit, Math.min(nextLimit - 40, start - settings.leadInMs));
      end = Math.min(nextLimit, Math.max(start + 40, end + settings.leadOutMs));
      if (end - start < settings.minDurationMs) {
        const missing = settings.minDurationMs - (end - start);
        const extendLeft = Math.min(missing / 2, Math.max(0, start - previousLimit));
        start -= extendLeft;
        end = Math.min(nextLimit, end + (missing - extendLeft));
      }
      if (end - start > settings.maxDurationMs) end = Math.min(nextLimit, start + settings.maxDurationMs);
      if (end <= start + 40) continue;
      caption.startMs = Math.max(0, Math.round(start));
      caption.endMs = Math.min(Math.round(end), Number.isFinite(mediaLimit) ? Math.round(mediaLimit) : Math.round(end));
      caption.timingSource = 'manual';
      caption.timingQuality = caption.timingQuality === 'low' ? 'medium' : caption.timingQuality || 'medium';
      caption.approved = false;
      captions[index] = reconcileCaptionWordTiming(beforeCaption, caption);
    }

    project.captions = captions;
    project.engineVersion = '0.7.10';
    project.updatedAt = new Date().toISOString();
    return persist(project);
  });
}
