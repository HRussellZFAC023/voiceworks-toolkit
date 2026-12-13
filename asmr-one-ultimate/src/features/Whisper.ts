/**
 * Whisper - Real-time WebGPU transcription (rebuilt)
 *
 * - Captures bounded live audio directly from the <audio> element
 * - Uses a size-capped compatibility decode only when live capture is unavailable
 * - Uses Transformers.js in a Web Worker with an exact, user-visible backend
 * - Emits live segments to Learner Mode + mini player
 * - Caches transcripts per track for near-instant reloads
 */

import { KikoeruBridge } from '../infrastructure/KikoeruBridge';
import { Logger, Config, I18n } from '../core/Utils';
import { EventBus } from '../core/EventBus';
import { createWhisperWorker } from './WhisperWorkerLoader';
import {
    capRollingTranscriptRepetition,
    isWhisperHallucinationText,
    processRawChunks,
    restoreRollingTranscriptRepetitionRuns,
    sanitizeWhisperText,
} from './whisperProcessing';
import type { RawChunk, ProcessedSegment } from './whisperProcessing';
import { getAudioElement, isChinese } from '../core/DomUtils';
import { SharedCache, CacheKeys } from '../core/Cache';
import { MLCrashGuard } from '../core/MLCrashGuard';
import type {
    WhisperSegment,
    WhisperWord,
    WhisperState,
    KikoeruStoreState,
    PlayerTrack,
    TranslationSourceHint,
} from '../types';
import { AppStore } from '../store/AppStore';
import { TranslationService } from '../services/TranslationService';
import { AudioCache } from '../infrastructure/AudioCache';
import { gmRequest } from '../infrastructure/HttpClient';
import { GpuScheduler, Priority } from '../core/GpuScheduler';
import {
    DeviceCapabilities,
    getWebGpuComputeProfile,
    getWhisperMinWebGpuBufferBytes,
    isFirefoxMacWhisperCompatibilityProfile,
    probeWebGpuComputeProfile,
} from '../core/DeviceCapabilities';
import { CentralObserver } from '../core/CentralObserver';
import { buildLrcFromSegments, buildVttFromSegments } from './transcriptFileUtils';
import { correctWhisperText } from '../data/nsfw-glossary';
import { connectAudioPcmTap, downmixSpeechPreserving, hasSharedSourceNode } from '../core/AudioAnalysis';
import { resolveLearnerSecondaryLanguage } from './learnerSubtitleMode';
import {
    getWhisperStallWatchdogMs,
    updateWhisperInferenceDurationEwma,
} from './whisperInferencePolicy';
import {
    addWhisperCoverage,
    getWhisperContiguousEnd,
    normalizeWhisperCoverage,
    subtractWhisperCoverage,
    summarizeWhisperCoverage,
} from './whisperCoverage';
import type { WhisperCoverageRange } from './whisperCoverage';
import {
    buildWhisperCacheCheckpoint,
    sanitizeWhisperCachedTranscript,
} from './whisperCachePolicy';
import type { WhisperCachedTranscript as CachedTranscript } from './whisperCachePolicy';
import {
    buildWhisperCompletionState,
    buildWhisperPartialState,
    buildWhisperProgressDispatch,
    buildWhisperRuntimeProgress,
    resolveWhisperListenerStatusKey,
} from './whisperProgressPolicy';
import type { WhisperProgressPhase } from './whisperProgressPolicy';
import { selectWhisperSchedulingWindow } from './whisperSchedulingPolicy';

// ============================================================================
// Constants
// ============================================================================

const TARGET_SAMPLE_RATE = 16000;
const AUTO_START_READINESS_TIMEOUT_MS = 15_000;
const AUTO_START_OBSERVER_ID = 'whisper-auto-start-readiness';
// The worker executes inference sequentially. Keep one active inference and at
// most one replaceable queued window so slow devices cannot accumulate a large
// FIFO that later looks stalled.
const DEFAULT_MAX_PENDING_CHUNKS = 3;
const DEFAULT_MODEL = 'onnx-community/whisper-small_timestamped';
// Base is the conservative quality/performance default for Firefox on Apple
// M1. Use the timestamped export so Auto can provide real word-aligned karaoke.
const M1_AUTO_MODEL = 'onnx-community/whisper-base_timestamped';
// Use the timestamped export: word-level karaoke needs the cross_attentions
// graph outputs, which only the `_timestamped` builds expose, and it costs
// nothing (119.7 MB vs 119.6 MB for the same encoder fp32 + decoder q4 pair).
const TINY_MODEL = 'onnx-community/whisper-tiny_timestamped';

// Discoverable, browser-compatible Whisper model presets. `auto` defers to the
// legacy `whisperModel` config (safe adaptive behavior). Explicit presets map to
// official onnx-community IDs. Large v3 Turbo is experimental/heavy.
type WhisperModelPreset = 'auto' | 'tiny' | 'base' | 'small' | 'medium' | 'large-v3-turbo';
type WhisperDtype = 'auto' | 'fp32' | 'fp16' | 'q8' | 'q4' | 'q4f16' | 'int8';
type WhisperExecutionDevice = 'auto' | 'webgpu' | 'wasm' | 'split';

const WHISPER_PRESET_MODELS: Record<Exclude<WhisperModelPreset, 'auto'>, string> = {
    tiny: TINY_MODEL,
    base: 'onnx-community/whisper-base_timestamped',
    small: 'onnx-community/whisper-small_timestamped',
    medium: 'onnx-community/whisper-medium_timestamped',
    'large-v3-turbo': 'onnx-community/whisper-large-v3-turbo_timestamped',
};

const MANUAL_PREPARATION_PRESETS = new Set<WhisperModelPreset>([
    'medium',
    'large-v3-turbo',
]);

function normalizeWhisperModelPreset(value: unknown): WhisperModelPreset {
    const normalized = String(value || 'auto').trim().toLowerCase();
    return normalized === 'auto' || normalized in WHISPER_PRESET_MODELS
        ? normalized as WhisperModelPreset
        : 'auto';
}

function normalizeWhisperDtype(value: unknown): WhisperDtype {
    const normalized = String(value || 'auto').trim().toLowerCase();
    return normalized === 'fp32'
        || normalized === 'fp16'
        || normalized === 'q8'
        || normalized === 'q4'
        || normalized === 'q4f16'
        || normalized === 'int8'
        ? normalized
        : 'auto';
}

function normalizeWhisperExecutionDevice(value: unknown): WhisperExecutionDevice {
    const normalized = String(value || 'auto').trim().toLowerCase();
    return normalized === 'webgpu' || normalized === 'wasm' || normalized === 'split'
        ? normalized
        : 'auto';
}

function normalizeNoRepeatNgramSize(value: unknown): number {
    const numeric = typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
    return Number.isFinite(numeric) ? Math.max(0, Math.min(10, Math.round(numeric))) : 6;
}

function normalizeRepetitionPenalty(value: unknown): number {
    const numeric = typeof value === 'number'
        ? value
        : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
    return Number.isFinite(numeric) ? Math.max(1, Math.min(2, numeric)) : 1.15;
}

function requiresManualModelPreparation(preset: WhisperModelPreset): boolean {
    return MANUAL_PREPARATION_PRESETS.has(preset);
}

/**
 * Resolve a model-preset config value to a concrete model ID. `auto` (or any
 * unknown value) resolves to the configured `whisperModel` compatibility value.
 */
export function resolveWhisperModelPreset(preset: string, configuredModel: string): string {
    const normalized = normalizeWhisperModelPreset(preset);
    if (normalized in WHISPER_PRESET_MODELS) {
        return WHISPER_PRESET_MODELS[normalized as keyof typeof WHISPER_PRESET_MODELS];
    }
    return String(configuredModel || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
}

const MODEL_LOAD_STALL_TIMEOUT_MS = 120_000;
// Firefox can retain an ORT WebGPU session briefly after Worker.terminate().
// Starting the replacement immediately has reproduced a first-inference
// BufferManager::Download / "Buffer unmapped" failure on Apple M1.
const FIREFOX_WEBGPU_RESTART_COOLDOWN_MS = 1_500;
const FIREFOX_WEBGPU_RECOVERY_COOLDOWN_MAX_MS = 12_000;
const CACHE_TTL_MS = 1000 * 60 * 60 * 24 * 90; // 90 days
const CACHE_CHECKPOINT_INTERVAL_MS = 10_000;
const MODEL_READY_TTL_MS = 1000 * 60 * 60 * 24 * 30; // 30 days
// No lookahead limit — transcribe the entire audio from start to finish.
// DEFAULT_MAX_PENDING_CHUNKS provides natural backpressure (one active + one queued).
// First window after a start/scrub. Short enough that a caption appears within
// a few seconds; full-length windows take over immediately afterwards.
const BOOTSTRAP_CHUNK_LENGTH_S = 8;
// ~-55 dBFS. Above room tone and handling noise, below quiet ASMR speech, so a
// "no text" window is only retried when it plausibly contained something.
const QUIET_RETRY_MIN_RMS = 0.0018;
// Backlog past which live transcription abandons the gap and re-anchors to the
// playhead. Deliberately generous: a couple of slow windows must not cause a
// visible skip, but a minute of drift must not become permanent.
const LIVE_RESYNC_MIN_BACKLOG_SEC = 60;
const INITIAL_BACKFILL_SEC = 30;
const SEEK_BACKFILL_SEC = 15;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_WORKER_UPDATE_INTERVAL_MS = 200;
const AUDIO_DECODE_TIMEOUT_MIN_MS = 90_000;
const AUDIO_DECODE_TIMEOUT_MAX_MS = 600_000;
const AUDIO_DECODE_TIMEOUT_PER_MIB_MS = 3_000;
const MAX_LIVE_PCM_SECONDS = 180;
const LIVE_PCM_TRIM_SECONDS = 30;
const INITIAL_LIVE_PCM_SECONDS = 12;
const MAX_FALLBACK_AUDIO_BYTES = 32 * 1024 * 1024;
const BOUNDED_AUDIO_STREAM_INACTIVITY_MS = 30_000;
const BOUNDED_AUDIO_STREAM_TOTAL_MS = 120_000;
const TRANSLATE_AHEAD_MAX_SEGMENTS_PER_RUN = 50;
const TRANSCRIPT_CACHE_POLICY_VERSION = 2;
const GPU_ERROR_PATTERN =
    /createBuffer|RangeError|out of memory|OOM|allocation|device lost|GPUDevice|createComputePipeline|createShaderModule|mapAsync|MapAsyncStatus|mapping webgpu buffer|failed to download data from buffer|buffer unmapped|invalid buffer|Instance reference|AbortError|release session|invalid session|index out of bounds|reading 'destroy'|reading 'dispose'/i;
const EXPLICIT_DEVICE_LOSS_PATTERN = /device lost|Instance reference|release session|invalid session|reading 'destroy'|reading 'dispose'/i;

function normalizeLanguageCode(language: string): 'ja' | 'zh' | 'en' | '' {
    const normalized = String(language || '').trim().toLowerCase().split('-')[0];
    if (normalized === 'japanese' || normalized === 'ja' || normalized === 'jp') return 'ja';
    if (normalized === 'chinese' || normalized === 'zh' || normalized === 'cn' || normalized === 'cmn') return 'zh';
    if (normalized === 'english' || normalized === 'en') return 'en';
    return '';
}

type WhisperWorkLanguageContext = {
    id?: number | string;
    source_id?: string;
    original_workno?: string | null;
    translation_info?: {
        lang?: string | null;
        is_original?: boolean;
    } | null;
} | null | undefined;

/**
 * Resolve the model's spoken-language constraint. `auto` is content-aware and
 * Japanese-first because very short live chunks are otherwise frequently
 * misdetected as English. `detect` remains available for unconstrained model
 * detection.
 */
export function resolveWhisperLanguage(
    configuredLanguage: string,
    work?: WhisperWorkLanguageContext,
): string {
    const configured = String(configuredLanguage || 'auto').trim().toLowerCase();
    if (configured === 'detect') return '';

    const base = configured.split('-')[0];
    if (configured && configured !== 'auto') {
        if (base === 'ja' || base === 'jp') return 'japanese';
        if (base === 'zh' || base === 'cn' || base === 'cmn') return 'chinese';
        if (base === 'en') return 'english';
        return base;
    }

    // A translated catalogue edition describes page text, not necessarily the
    // spoken audio. RJ01503719, for example, is tagged CHI_HANS with
    // is_original=false but retains the Japanese source audio. Only constrain
    // from catalogue metadata when it explicitly describes an original work.
    if (work?.translation_info?.is_original === true) {
        const workLang = String(work.translation_info.lang || '').toUpperCase();
        if (workLang.includes('CHI') || workLang.includes('ZH')) return 'chinese';
        if (workLang.includes('ENG') || workLang.includes('EN')) return 'english';
        if (workLang.includes('JPN') || workLang.includes('JA')) return 'japanese';
    }
    return 'japanese';
}

class AudioFallbackLimitError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'AudioFallbackLimitError';
    }
}

// ============================================================================
// Worker message types
// ============================================================================

type WorkerProgressMessage = {
    status: 'progress';
    file?: string;
    progress?: number;
    loaded?: number;
    total?: number;
    message?: string;
    chunkId?: number;
};

type ChunkWordEntry = { text: string; start: number | null; end: number | null };

type ChunkEntry = {
    text: string;
    timestamp?: [number | null, number | null];
    words?: ChunkWordEntry[];
};

type WorkerCompleteMessage = {
    status: 'complete';
    data: {
        text?: string;
        rawChunks?: RawChunk[];
        inputRms?: number;
        wordTimestamps?: boolean;
        inferenceElapsedMs?: number | null;
    };
    chunkId?: number;
};

type WorkerReadyMessage = {
    status: 'ready';
    backend?: string;
    vendor?: string;
    model?: string | null;
    dtype?: string;
    chunkId?: number;
};

type WorkerInitMessage = {
    status: 'initiate';
    backend?: string;
    vendor?: string;
    reason?: string;
    chunkId?: number;
};

type WorkerErrorMessage = { status: 'error'; data?: { message?: string; gpuFailure?: boolean }; chunkId?: number };

type WorkerDeviceLostMessage = { status: 'gpu-device-lost'; data?: { message?: string } };

type WorkerQueuedMessage = {
    status: 'queued';
    chunkId?: number;
    data?: { queueDepth?: number };
};

type WorkerStartedMessage = {
    status: 'started';
    chunkId?: number;
    data?: { queueDepth?: number };
};

type WorkerHeartbeatMessage = {
    status: 'heartbeat';
    chunkId?: number;
    data?: { phase?: string; partialText?: string };
};

type WorkerDroppedMessage = {
    status: 'dropped';
    chunkId?: number;
    data?: { reason?: string; replacedByChunkId?: number };
};

type WorkerPoisonedMessage = {
    status: 'worker-poisoned';
    chunkId?: number;
    data?: {
        reason?: string;
        message?: string;
        gpuFailure?: boolean;
        chunkId?: number;
        elapsedMs?: number;
        budgetMs?: number;
        kind?: 'cold-start' | 'warm';
        backend?: string;
        model?: string;
        chunkLengthS?: number;
        observedInferenceMs?: number | null;
    };
};

type WorkerLoadFailedMessage = {
    status: 'load-failed';
    backend?: string;
    model?: string | null;
    dtype?: string;
    data?: {
        message?: string;
        backend?: string;
        model?: string | null;
        dtype?: string;
        sessionPoisoned?: boolean;
    };
    chunkId?: number;
};

type WorkerMessage =
    | WorkerProgressMessage
    | WorkerCompleteMessage
    | WorkerReadyMessage
    | WorkerInitMessage
    | WorkerErrorMessage
    | WorkerDeviceLostMessage
    | WorkerQueuedMessage
    | WorkerStartedMessage
    | WorkerHeartbeatMessage
    | WorkerDroppedMessage
    | WorkerPoisonedMessage
    | WorkerLoadFailedMessage;

// ============================================================================
// Whisper Controller
// ============================================================================

interface WhisperSettings {
    preset: WhisperModelPreset;
    model: string;
    /** Resolved before loading and held exact for the whole run. */
    backend: 'webgpu' | 'wasm';
    subtask: string;
    language: string;
    multilingual: boolean;
    chunkLengthS: number;
    strideLengthS: number;
    adaptiveCatchUp: boolean;
    catchUpChunkLengthS: number;
    catchUpStrideLengthS: number;
    cacheTranscripts: boolean;
    autoWarmup: boolean;
    maxPendingChunks: number;
    pollIntervalMs: number;
    workerUpdateIntervalMs: number;
    idleUnloadMs: number;
    forceWasm: boolean;
    preferLowPowerAdapter: boolean;
    minWebgpuBufferBytes: number;
    executionDevice: WhisperExecutionDevice;
    encoderDtype: WhisperDtype;
    decoderDtype: WhisperDtype;
    noRepeatNgramSize: number;
    repetitionPenalty: number;
}

export type WhisperAutoWarmupSuppressionReason =
    | 'force-wasm'
    | 'device-capability'
    | 'manual-model-preparation';

interface WhisperLoadedPlan {
    model: string;
    backend: WhisperSettings['backend'];
    multilingual: boolean;
}

interface WhisperWorkerInit {
    worker: Worker;
    generation: number;
    plan: Readonly<WhisperLoadedPlan>;
    configKey: string;
}

interface WhisperTranslationPlan {
    settings: WhisperSettings;
    sourceLang: ReturnType<typeof normalizeLanguageCode>;
    targetLang: string;
}

interface PoisonedWorkerRecoveryPlan {
    reason: string;
    terminal: boolean;
    terminalReason: string;
    requestedResume: number;
    resumeFrom: number;
    droppedSeconds: number;
}

function buildPoisonedWorkerRecoveryPlan(input: {
    reason: string;
    queuedOffsets: number[];
    transcribedUpTo: number;
    pcmBufferStartTime: number;
    consecutiveTimeouts: number;
    maximumTimeouts: number;
}): PoisonedWorkerRecoveryPlan {
    const requestedResume = input.queuedOffsets.length > 0
        ? Math.min(...input.queuedOffsets)
        : Math.max(input.pcmBufferStartTime, input.transcribedUpTo - SEEK_BACKFILL_SEC);
    const terminal = input.consecutiveTimeouts >= input.maximumTimeouts;
    return {
        reason: input.reason,
        terminal,
        terminalReason: input.reason === 'inference-timeout'
            ? 'inference-timeout-terminal'
            : `${input.reason}-terminal`,
        requestedResume,
        resumeFrom: Math.max(requestedResume, input.pcmBufferStartTime),
        droppedSeconds: Math.max(0, input.pcmBufferStartTime - requestedResume),
    };
}

function resolveWorkerModel(model: string, multilingual: boolean): string {
    if (multilingual || model.startsWith('distil-whisper/')) return model;
    if (model.endsWith('_timestamped')) {
        return `${model.slice(0, -'_timestamped'.length)}.en_timestamped`;
    }
    return `${model}.en`;
}

function createLoadedPlan(settings: WhisperSettings): Readonly<WhisperLoadedPlan> {
    return Object.freeze({
        model: resolveWorkerModel(settings.model, settings.multilingual),
        backend: settings.backend,
        multilingual: settings.multilingual,
    });
}

function createWorkerConfigKey(settings: WhisperSettings): string {
    return JSON.stringify([
        resolveWorkerModel(settings.model, settings.multilingual),
        settings.backend,
        settings.multilingual,
        settings.executionDevice,
        settings.encoderDtype,
        settings.decoderDtype,
        settings.subtask,
        settings.language,
        settings.chunkLengthS,
        settings.strideLengthS,
        settings.noRepeatNgramSize,
        settings.repetitionPenalty,
        settings.preferLowPowerAdapter,
        settings.minWebgpuBufferBytes,
    ]);
}

function isSameLoadedPlan(
    left: Readonly<WhisperLoadedPlan> | null | undefined,
    right: Readonly<WhisperLoadedPlan> | null | undefined,
): boolean {
    return !!left
        && !!right
        && left.model === right.model
        && left.backend === right.backend
        && left.multilingual === right.multilingual;
}

function canReuseReadyWorker(
    worker: Worker | null,
    modelReady: boolean,
    loadedPlan: Readonly<WhisperLoadedPlan> | null,
    requestedPlan: Readonly<WhisperLoadedPlan>,
    loadedConfigKey: string,
    requestedConfigKey: string,
): boolean {
    return worker !== null
        && modelReady
        && loadedConfigKey === requestedConfigKey
        && isSameLoadedPlan(loadedPlan, requestedPlan);
}

function canReusePendingWorker(
    worker: Worker | null,
    pending: WhisperWorkerInit | null,
    requestedPlan: Readonly<WhisperLoadedPlan>,
    requestedConfigKey: string,
): boolean {
    return worker !== null
        && pending?.worker === worker
        && pending.configKey === requestedConfigKey
        && isSameLoadedPlan(pending.plan, requestedPlan);
}

function firstNonBlankString(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === 'string' && value.trim()) return value;
    }
    return '';
}

function displayModelName(model: string | null | undefined): string {
    const value = String(model || 'Whisper');
    const segments = value.split('/');
    return segments.at(-1) ?? value;
}

function displayDiagnosticValue(value: string): string {
    return value || 'unknown';
}

function isChineseSourceHint(sourceLang: ReturnType<typeof normalizeLanguageCode>): boolean {
    return sourceLang === '' || sourceLang === 'zh';
}

function getWhisperSourceLanguageHint(language: string): TranslationSourceHint {
    return normalizeLanguageCode(language) || 'auto';
}

function getWhisperOutputLanguageHint(settings: Pick<WhisperSettings, 'language' | 'subtask'>): TranslationSourceHint {
    return settings.subtask === 'translate'
        ? 'en'
        : getWhisperSourceLanguageHint(settings.language);
}

function getWhisperTimingLabel(timingQuality: WhisperState['timingQuality']): string {
    if (timingQuality === 'word') return I18n.t('whisperTimingWord');
    if (timingQuality === 'segment') return I18n.t('whisperTimingSegment');
    return I18n.t('whisperTimingPending');
}

function readWhisperAudioClock(audio: HTMLAudioElement | null): {
    playbackSeconds: number;
    knownDuration: number;
} {
    const playbackSeconds = Number(audio?.currentTime);
    const knownDuration = Number(audio?.duration);
    return {
        playbackSeconds: Number.isFinite(playbackSeconds) ? Math.max(0, playbackSeconds) : 0,
        knownDuration: Number.isFinite(knownDuration) ? Math.max(0, knownDuration) : 0,
    };
}

function resolveProgressBackend(
    settingsBackend: WhisperSettings['backend'] | undefined,
    loadedPlan: Readonly<WhisperLoadedPlan> | null,
): WhisperSettings['backend'] {
    return settingsBackend || loadedPlan?.backend || 'webgpu';
}

interface WhisperAudioFallbackSource {
    url: string;
    knownSizeBytes: number | null;
    allowUnknownSize: boolean;
    preferBoundedStreaming: boolean;
}

interface TranscriptIndexEntry {
    cacheKey: string;
    trackKey: string;
    trackTitle?: string;
    workId?: string;
    model: string;
    subtask: string;
    language: string;
    updatedAt: number;
    duration?: number;
}

export class Whisper {
    private static instance: Whisper | null = null;

    public static getInstance(): Whisper {
        if (!Whisper.instance) {
            Whisper.instance = new Whisper();
        }
        return Whisper.instance;
    }
    private bridge: KikoeruBridge;
    private worker: Worker | null = null;
    private audio: HTMLAudioElement | null = null;

    // Pre-decoded or live-captured PCM used by the chunk scheduler.
    private pcmBuffer: Float32Array | null = null;
    private pcmSourceUrl: string | null = null; // URL the pcmBuffer was decoded from
    private pcmDuration = 0; // seconds
    private pcmBufferStartTime = 0; // absolute media time represented by sample 0
    private pcmSampleLength = 0; // valid samples when live buffer has spare capacity
    private liveCaptureCleanup: (() => void) | null = null;
    private liveCaptureActive = false;
    private liveCaptureEnded = false;
    // True until the first window of a fresh live buffer has been dispatched.
    private bootstrapWindowPending = true;
    // Most recent backlog measurement, used to suppress optional re-work while
    // the transcriber is already behind the playhead.
    private lastBacklogSeconds = 0;
    // Window offsets that have already been retried as "quiet", so a region can
    // never be re-examined indefinitely.
    private readonly quietRetriedOffsets = new Set<number>();
    private transcribedUpTo = 0; // how far we've sent chunks to worker (seconds)
    private processingLoopId: number | null = null;

    private transcribing = false;
    private pendingChunks = 0;
    /** Hold scheduling after queue-full until the worker announces capacity. */
    private workerQueueSaturated = false;
    private nextChunkId = 0;
    private lastSegmentEnd = 0;
    private segments: WhisperSegment[] = [];
    private currentTrackSrc: string | null = null;
    private currentCacheSource: string | null = null;
    private currentCacheKey: string | null = null;
    private currentCacheIdentity: string | null = null;
    private chunkSendTimes = new Map<number, number>();
    private chunkGenerations = new Map<number, number>();
    private chunkOffsets = new Map<number, number>();
    private chunkAdvances = new Map<number, number>();
    private chunkWindowLengths = new Map<number, number>();
    private chunkStartedAt = new Map<number, number>();
    private chunkLastActivity = new Map<number, number>();
    private provisionalChunkText = new Map<number, { generation: number; text: string }>();
    private processedRanges: WhisperCoverageRange[] = [];
    private unavailableRanges: WhisperCoverageRange[] = [];
    private coverageOrigin = 0;
    /** Playhead-local anchor for live lag; never used for resume or completion. */
    private runtimeProgressOrigin = 0;
    /** Effective analyzed timeline seconds per wall-clock second for this exact run. */
    private throughputRatio: number | null = null;
    /** Recent direct worker inference duration for this frozen execution plan. */
    private inferenceDurationEwmaMs: number | null = null;
    private droppedBufferSeconds = 0;
    private timingQuality: 'word' | 'segment' | null = null;

    private statusEl: HTMLElement | null = null;
    private errorDismissTimer: number | null = null;

    private readonly modelLoadingProgress = new Map<string, number>();
    private autoWarmupStarted = false;
    /**
     * The Settings button promises to download/cache a model, not to pin its
     * compiled worker in memory. Heavy presets can retain several GiB across
     * the worker and GPU process, which also starves the host page renderer.
     */
    private manualModelPreparation = false;
    private modelLoadTimer: number | null = null;
    private modelReady = false;
    private activeRunSettings: Readonly<WhisperSettings> | null = null;
    private loadedPlan: Readonly<WhisperLoadedPlan> | null = null;
    private loadedWorkerConfigKey = '';
    private autoTranscribeWorkId: string | null = null;

    private finalizeOnIdle = false;
    private translationInFlight = new Set<string>();
    private lastTranslatedSegmentCount = 0;
    private translateAheadUpTo = 0; // seconds: segments up to this time already sent for translation
    private translationGeneration = 0;
    private activeTranslationQueueKeys = new Set<string>();
    private lastTranscribeProgressAt = 0;
    private lastPersistAt = 0;
    private cacheCheckpointTimer: number | null = null;
    private transcriptionGeneration = 0;
    private workerInitGeneration = 0;
    private workerInitPending: WhisperWorkerInit | null = null;
    private static readonly CHUNK_STALL_RECOVERY_COOLDOWN_MS = 10_000;
    private static readonly MAX_CHUNK_STALL_RECOVERIES = 1;
    private static readonly MAX_CONSECUTIVE_INFERENCE_TIMEOUTS = 2;
    private static readonly MAX_CONSECUTIVE_WEBGPU_RUNTIME_RECOVERIES = 4;
    private gpuCrashed = false;
    private idleUnloadTimer: number | null = null;
    private workerRestartTimer: number | null = null;
    private deferredWorkerSettings: WhisperSettings | null = null;
    private webGpuRestartNotBefore = 0;
    private loadLeaseRelease: (() => void) | null = null; // GpuScheduler load lease
    private enabled = false;
    private eventCleanups: Array<() => void> = [];
    private storeUnwatch: (() => void) | null = null;
    private loggedTranscriptKeys = new Set<string>();
    private _audioCache: AudioCache | null = null;
    private autoStartTimer: number | null = null;
    private deferredAutoStartCleanup: (() => void) | null = null;
    private fetchAbortController: AbortController | null = null;
    private chunkStallRecoveryCount = 0;
    private consecutiveInferenceTimeouts = 0;
    private lastChunkStallRecoveryAt = 0;
    private hasWorkerChunkActivity = false;
    /** Cold WebGPU shader compilation needs a longer watchdog than warm chunks. */
    private workerHasCompletedInference = false;
    /**
     * Blocks chunk scheduling between the first seeking event and the settled
     * destination. Queued work is invalidated immediately; an active inference
     * owns its Worker and is terminated once for the whole scrub burst.
     */
    private seekInProgress = false;
    /**
     * ORT inference cannot be cancelled inside a live Worker. A scrub that
     * starts with in-flight work therefore terminates that worker once, then
     * reloads the exact frozen run settings after the final destination settles.
     */
    private restartWorkerAfterSeek = false;

    private getAudioCache(): AudioCache | null {
        if (!AudioCache.objectUrls) return null;
        if (!this._audioCache) this._audioCache = new AudioCache();
        return this._audioCache;
    }

    constructor() {
        this.bridge = KikoeruBridge.getInstance();
        if (!Whisper.instance) {
            Whisper.instance = this;
        }
    }

    // ------------------------------------------------------------------------
    // Public API
    // ------------------------------------------------------------------------

    public enable(): void {
        if (this.enabled) return;
        this.enabled = true;
        Logger.log('[Whisper] Enabling Whisper...');

        // Measure GPU compute capability up front so Auto can pick a model tier
        // from what this adapter can actually do. Fire-and-forget: selection
        // falls back to the conservative profile until it resolves.
        void probeWebGpuComputeProfile().then((computeProfile) => {
            if (computeProfile) {
                Logger.log('[Whisper] WebGPU compute profile', computeProfile);
            }
        });

        // Mount the no-flow status overlay as soon as the host player exists,
        // not when model loading begins.
        this.reserveStatusSlot();
        CentralObserver.register('whisper-status-slot', () => this.reserveStatusSlot(), 100);
        this.setupEventListeners();

        const settings = this.getWhisperSettings();
        if (settings.autoWarmup && !this.autoWarmupStarted) {
            this.autoWarmupStarted = true;
            this.initWorker(settings);
        }

        // Use Vuex store.watch to reactively detect playback start.
        // This fires whenever AudioPlayer.playing transitions to true —
        // covers initial load, user pressing play, and track advances.
        // Guard against double registration (enable() called multiple times).
        if (!this.storeUnwatch) {
            this.storeUnwatch = this.bridge.store.watch?.(
                (state: KikoeruStoreState) => !!state.AudioPlayer?.playing,
                (playing: boolean) => {
                    if (this.enabled && playing && Config.get('alwaysTranscribe') && !this.transcribing) {
                        this.tryAutoStartForCurrentTrack();
                    }
                }
            ) || null;
        }

        // Also try immediately in case audio is already playing at enable() time
        if (Config.get('alwaysTranscribe')) {
            this.tryAutoStartForCurrentTrack();
        }
    }

    public disable(): void {
        if (!this.enabled) return;
        this.enabled = false;
        Logger.log('[Whisper] Disabling Whisper...');

        this.storeUnwatch?.();
        this.storeUnwatch = null;
        CentralObserver.unregister('whisper-status-slot');
        this.eventCleanups.splice(0).forEach((cleanup) => cleanup());

        // Clear auto mode before stopping so stopTranscription cannot preserve
        // active UI or schedule work for the next track.
        this.autoTranscribeWorkId = null;
        if (this.transcribing) {
            this.stopTranscription('disable');
        }

        this.clearAutoStartTimer();
        this.clearIdleUnloadTimer();
        this.clearModelLoadTimer();
        this.abortFetch();
        this.stopProcessingLoop();
        this.detachAudioListeners();
        this.resetWorker('disable');
        this.resetState('disable');
        this.statusEl?.parentElement?.classList.remove('asmr-whisper-status-host');
        this.statusEl?.remove();
        this.statusEl = null;
        this.audio = null;
        this.currentTrackSrc = null;
        this.autoWarmupStarted = false;
        this.setButtonsActive(false);
        AppStore.setWhisperState({
            isTranscribing: false,
            isLoadingModel: false,
            progress: 0,
            progressMessage: '',
            currentTrackSrc: null,
            stage: 'idle',
            model: null,
            backend: null,
            processedSeconds: 0,
            processedThroughSeconds: 0,
            skippedSeconds: 0,
            totalSeconds: 0,
            playbackSeconds: 0,
            backlogSeconds: 0,
            pendingChunks: 0,
            timingQuality: null,
        });
    }

    /**
     * Try to auto-start transcription for the current track.
     * Returns true if transcription was started (or is already running).
     */
    private tryAutoStartForCurrentTrack(): boolean {
        if (this.transcribing) return true;
        const track = this.bridge.currentTrack;
        const rawSrc = track?.hash || this.resolveTrackUrl(track);
        if (!rawSrc) return false;
        const src = this.resolveOriginalUrl(rawSrc);

        Logger.debug('[Whisper] Always-transcribe: auto-starting for current track');
        this.currentTrackSrc = src;
        this.autoTranscribeWorkId = this.bridge.currentWorkId || null;
        this.scheduleAutoStart(this.autoTranscribeWorkId || '');
        return true;
    }

    public warmupModel(force = false): void {
        // An explicit Settings action owns this initialization independently of
        // the automatic preference, so later opting out must not cancel it.
        this.autoWarmupStarted = false;
        if (force) {
            if (this.transcribing) {
                this.stopTranscription('model-change');
            }
            this.clearModelLoadTimer();
            this.resetWorker('model-change');
            this.modelLoadingProgress.clear();
            AppStore.setWhisperState({
                isTranscribing: this.transcribing,
                isLoadingModel: false,
                progress: 0,
                progressMessage: '',
                currentTrackSrc: this.currentTrackSrc,
            });
            this.clearStatus();
        }
        this.manualModelPreparation = true;
        const settings = this.getWhisperSettings();
        // Just trigger the worker and let it report progress.
        this.initWorker(settings);
    }

    private cancelAutomaticWarmup(reason: string): void {
        const ownsIdleWarmup = this.autoWarmupStarted && !this.transcribing;
        this.autoWarmupStarted = false;
        if (!ownsIdleWarmup) return;

        const hasDeferredRestart = this.workerRestartTimer !== null;
        const hasInFlightInit = this.workerInitPending !== null
            || (!!this.worker && !this.modelReady);
        if (!hasDeferredRestart && !hasInFlightInit) return;

        this.resetWorker(reason, true);
        AppStore.setWhisperState({
            isTranscribing: false,
            isLoadingModel: false,
            progress: 0,
            progressMessage: '',
            stage: 'idle',
        });
        this.clearStatus();
    }

    // ------------------------------------------------------------------------
    // Event wiring
    // ------------------------------------------------------------------------

    private setupEventListeners(): void {
        if (this.eventCleanups.length > 0) return;
        this.eventCleanups.push(EventBus.on('whisper:toggle', () => {
            this.reserveStatusSlot();
            this.toggleTranscription();
        }));

        // Listen for centralized track change events from KikoeruBridge
        this.eventCleanups.push(EventBus.on('track:change', (payload) => {
            this.reserveStatusSlot();
            const track = payload.track;
            // Use hash as canonical ID (AudioCache mutates mediaStreamUrl/src to blob URLs,
            // which would trigger false change detections). Resolve blob URLs as fallback.
            const rawSrc = track.hash || this.resolveTrackUrl(track);
            const newSrc = rawSrc ? this.resolveOriginalUrl(rawSrc) : null;
            if (newSrc && newSrc !== this.currentTrackSrc) {
                Logger.debug('[Whisper] Track change event received via EventBus', { newSrc });
                this.handleTrackChange(newSrc);
            }
        }));

        // A real device loss affects all WebGPU workers. Preserve the selected
        // Whisper plan and stop visibly instead of silently changing backend.
        this.eventCleanups.push(EventBus.on('gpu:device-lost-broadcast', ({ source }) => {
            if (source === 'whisper') return; // Already handled by our own error path
            const settings = this.getExecutionSettings();
            if (settings.backend !== 'webgpu' || (!this.worker && !this.transcribing)) return;
            Logger.warn(`[Whisper] GPU device lost in ${source} worker; stopping the pinned WebGPU run`);
            this.gpuCrashed = true;
            this.failPinnedSelection(I18n.t('whisperGpuCrashed'), `device-lost-broadcast:${source}`);
        }));

        this.eventCleanups.push(EventBus.on('fullscreen:enter', () => {
            this.clearStatus();
        }));
        this.eventCleanups.push(EventBus.on('fullscreen:exit', () => {
            this.reserveStatusSlot();
        }));

        this.eventCleanups.push(EventBus.on('config:change', ({ key, value }) => {
            if (key === 'subtitleLang' || key === 'learnerSubtitleMode' || key === 'translateMode' || key === 'translateCnToJp') {
                this.resetTranslationAheadState();
                if (this.segments.length > 0) void this.translateAhead();
                return;
            }
            if (key !== 'forceWhisperWasm' && key !== 'whisperModel'
                && key !== 'whisperModelPreset' && key !== 'whisperLanguage'
                && key !== 'whisperAdaptiveWindow'
                && key !== 'whisperLiveChunkSec' && key !== 'whisperLiveOverlapSec'
                && key !== 'whisperAutoWarmup'
                && key !== 'whisperCustomModelId'
                && key !== 'whisperEncoderDtype' && key !== 'whisperDecoderDtype'
                && key !== 'whisperExecutionDevice'
                && key !== 'whisperNoRepeatNgramSize'
                && key !== 'whisperRepetitionPenalty'
                && key !== 'whisperTask') return;
            if (key === 'whisperAutoWarmup') {
                if (value !== true) {
                    this.cancelAutomaticWarmup('auto-warmup-disabled');
                    return;
                }
                const settings = this.getWhisperSettings();
                if (settings.autoWarmup && !this.transcribing) {
                    this.autoWarmupStarted = true;
                    this.initWorker(settings);
                }
                return;
            }
            const forceWasmEnabled = key === 'forceWhisperWasm' && value === true;
            if (key === 'forceWhisperWasm') {
                Logger.log(`[Whisper] Force WASM ${forceWasmEnabled ? 'enabled' : 'disabled'} via settings`);
            }

            const wasTranscribing = this.transcribing;
            if (!wasTranscribing) {
                this.cancelAutomaticWarmup(`config-change-${key}`);
            }
            if (wasTranscribing) {
                this.stopTranscription('whisper-config-change');
            }
            if (this.worker) {
                this.resetWorker(`config-change-${key}`);
            } else {
                // A previous idle unload may have removed the worker while the
                // Settings panel still held a 100% ready state for the old
                // model. A model-affecting change always invalidates that UI.
                this.modelReady = false;
            }
            AppStore.setWhisperState({
                isTranscribing: false,
                isLoadingModel: false,
                progress: 0,
                progressMessage: '',
                stage: 'idle',
            });

            const settings = this.getWhisperSettings();
            const requiresManualPreparation = key === 'whisperModelPreset'
                && requiresManualModelPreparation(settings.preset);
            if (wasTranscribing && !requiresManualPreparation) {
                const audio = getAudioElement();
                if (audio && !audio.paused) {
                    this.startTranscription().catch(err => Logger.error('[Whisper] Restart after settings change failed:', err));
                }
            } else {
                if (settings.autoWarmup) {
                    this.autoWarmupStarted = true;
                    this.initWorker(settings);
                }
            }
        }));

        const flushCheckpoint = () => {
            if (this.transcribing) this.flushCacheCheckpoint(false);
        };
        const handlePageHide = () => {
            flushCheckpoint();
            // A bfcache transition can freeze the document before the normal
            // seek debounce fires. Commit the latest media position now so a
            // restored page cannot resume from the pre-scrub cursor.
            this.settleSeek(false);
            // A full-page navigation does not run feature disable reliably.
            // Terminate the WebGPU owner synchronously so the next document
            // cannot compile a second ORT session over the old one.
            if (this.worker) {
                // Chunk submission advances the scheduling cursor before
                // inference completes. A bfcache pagehide destroys the worker
                // but preserves this controller instance, so retain the
                // earliest unfinished offset before reset clears its tracking.
                this.rewindToEarliestPendingChunk();
                this.resetWorker('pagehide', true);
            }
        };
        const handlePageShow = (event: PageTransitionEvent) => {
            if (!event.persisted || !this.enabled || !this.transcribing) return;
            this.initWorker(this.getExecutionSettings());
        };
        const flushHiddenCheckpoint = () => {
            if (document.visibilityState === 'hidden') flushCheckpoint();
        };
        window.addEventListener('pagehide', handlePageHide);
        window.addEventListener('pageshow', handlePageShow);
        document.addEventListener('visibilitychange', flushHiddenCheckpoint);
        this.eventCleanups.push(() => {
            window.removeEventListener('pagehide', handlePageHide);
            window.removeEventListener('pageshow', handlePageShow);
            document.removeEventListener('visibilitychange', flushHiddenCheckpoint);
        });
    }

    private handleTrackChange(newSrc: string): void {
        const currentWorkId = this.bridge.currentWorkId;
        const wasAutoTranscribing = this.autoTranscribeWorkId !== null;
        const sameWork = wasAutoTranscribing && currentWorkId === this.autoTranscribeWorkId;

        Logger.debug('[Whisper] Track changed.', {
            previous: this.currentTrackSrc,
            next: newSrc,
            sameWork,
            autoTranscribeWorkId: this.autoTranscribeWorkId,
            currentWorkId
        });

        // Cancel any pending auto-start from a previous track change
        this.clearAutoStartTimer();

        // Abort any in-flight audio download for the previous track
        this.abortFetch();

        // Flush stale chunks from the worker queue so they don't waste compute time
        // or delay new track's processing. Results would be generation-filtered anyway,
        // but flushing prevents the worker from decoding old audio chunks.
        if (this.worker) {
            this.worker.postMessage({ type: 'flush-queue' });
        }

        if (this.transcribing) {
            this.stopTranscription('track-change');
        }
        this.currentTrackSrc = newSrc;
        this.resetState('track-change');
        EventBus.emit('whisper:clear', undefined);

        // Immediately check cache and emit snapshot so LearnerSubtitles can render
        // without waiting for the 500ms scheduleAutoStart delay.
        this.emitCachedSnapshotIfAvailable(newSrc);

        // If we were auto-transcribing and still on the same work, restart transcription
        if (sameWork) {
            Logger.debug('[Whisper] Auto-restarting transcription for same work');
            this.scheduleAutoStart(currentWorkId);
        } else if (Config.get('alwaysTranscribe')) {
            // Always-transcribe mode: auto-start on every track change
            Logger.debug('[Whisper] Always-transcribe enabled, auto-starting for new track');
            this.autoTranscribeWorkId = currentWorkId;
            this.scheduleAutoStart(currentWorkId);
        } else if (wasAutoTranscribing && currentWorkId !== this.autoTranscribeWorkId) {
            // Work changed - clear auto-transcribe state
            Logger.debug('[Whisper] Work changed, clearing auto-transcribe state');
            this.autoTranscribeWorkId = null;
            this.setButtonsActive(false);
        }
    }

    /**
     * Schedule auto-start transcription with a cancellable timer.
     * Prevents stale starts when tracks are skipped rapidly.
     */
    private scheduleAutoStart(workId: string): void {
        this.clearAutoStartTimer();
        this.autoStartTimer = window.setTimeout(() => {
            this.autoStartTimer = null;
            if (this.isAutoStartScopeCurrent(workId)) {
                this.deferAutoStartUntilPlaybackReady(workId);
            }
        }, 500);
    }

    private isAutoStartScopeCurrent(workId: string): boolean {
        if (!this.enabled || this.transcribing) return false;
        let currentWorkId = '';
        try {
            currentWorkId = this.bridge.currentWorkId || '';
        } catch {
            // The bridge may still be attaching during userscript startup.
        }
        if (workId && currentWorkId && currentWorkId !== workId) return false;
        if (this.autoTranscribeWorkId === workId) return true;
        if (!Config.get('alwaysTranscribe')) return false;

        return !workId || !currentWorkId || currentWorkId === workId;
    }

    private isPlaybackReadyForAutoStart(audio: HTMLAudioElement): boolean {
        return !audio.paused
            && !audio.ended
            && !!(audio.currentSrc || audio.src)
            && audio.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA;
    }

    private deferAutoStartUntilPlaybackReady(workId: string): void {
        this.deferredAutoStartCleanup?.();

        let readinessTimeout: number | null = null;
        const cleanup = () => {
            document.removeEventListener('playing', handlePlaying, true);
            CentralObserver.unregister(AUTO_START_OBSERVER_ID);
            if (readinessTimeout !== null) {
                clearTimeout(readinessTimeout);
                readinessTimeout = null;
            }
            if (this.deferredAutoStartCleanup === cleanup) {
                this.deferredAutoStartCleanup = null;
            }
        };
        const tryStart = (eventTarget?: EventTarget | null) => {
            if (!this.isAutoStartScopeCurrent(workId)) {
                cleanup();
                return;
            }

            const audio = getAudioElement();
            // A detached node can emit `playing` while Vue is replacing the
            // player. Only the current document audio element may start a run.
            if (!audio || (eventTarget && eventTarget !== audio)) return;
            if (!this.isPlaybackReadyForAutoStart(audio)) return;

            cleanup();
            this.startTranscription().catch(err => Logger.error('[Whisper] Deferred auto-start failed:', err));
        };
        const handlePlaying = (event: Event) => {
            tryStart(event.target);
        };

        this.deferredAutoStartCleanup = cleanup;
        document.addEventListener('playing', handlePlaying, true);
        CentralObserver.register(AUTO_START_OBSERVER_ID, () => tryStart(), 0);
        readinessTimeout = window.setTimeout(() => {
            Logger.debug('[Whisper] Auto-start readiness wait expired');
            cleanup();
        }, AUTO_START_READINESS_TIMEOUT_MS);

        // Covers tracks that became ready between the 500ms callback and
        // listener registration without relying on another DOM mutation.
        tryStart();
    }

    private clearAutoStartTimer(): void {
        if (this.autoStartTimer !== null) {
            clearTimeout(this.autoStartTimer);
            this.autoStartTimer = null;
        }
        this.deferredAutoStartCleanup?.();
    }

    private abortFetch(): void {
        if (this.fetchAbortController) {
            this.fetchAbortController.abort();
            this.fetchAbortController = null;
        }
    }

    private isGpuErrorMessage(message: string): boolean {
        return this.getEffectiveBackend() === 'webgpu' && GPU_ERROR_PATTERN.test(message);
    }

    private isExplicitDeviceLossMessage(message: string): boolean {
        return EXPLICIT_DEVICE_LOSS_PATTERN.test(message);
    }

    private getWasmPolicyReason(): string | null {
        const executionDevice = normalizeWhisperExecutionDevice(Config.get('whisperExecutionDevice'));
        if (executionDevice === 'wasm') return 'whisperExecutionDevice';
        if (executionDevice !== 'auto') return null;
        if (Config.get('forceWhisperWasm') === true) return 'forceWhisperWasm';
        return null;
    }

    private shouldForceWasm(): boolean {
        return this.getWasmPolicyReason() !== null;
    }

    private getExecutionSettings(): WhisperSettings {
        return this.activeRunSettings
            ? { ...this.activeRunSettings }
            : this.getWhisperSettings();
    }

    private failPinnedSelection(message: string, reason: string): void {
        const wasTranscribing = this.transcribing;
        this.clearModelLoadTimer();
        this.resetWorker(reason, true);
        if (wasTranscribing) {
            this.stopTranscription(reason);
        }
        EventBus.emit('whisper:error', { message });
        AppStore.setWhisperState({
            isTranscribing: false,
            isLoadingModel: false,
            progress: 0,
            progressMessage: message,
            stage: 'error',
            pendingChunks: 0,
        });
        this.showStatus(`<span class="whisper-error-indicator">${this.escapeHtml(message)}</span>`);
    }

    // ------------------------------------------------------------------------
    // Transcription control
    // ------------------------------------------------------------------------

    private toggleTranscription(): void {
        if (this.transcribing) {
            // User manually turned off - clear auto-transcribe for this work
            this.autoTranscribeWorkId = null;
            this.stopTranscription('toggle');
        } else {
            this.startTranscription().catch(err => Logger.error('[Whisper] Toggle start failed:', err));
        }
    }

    private async startTranscription(): Promise<void> {
        if (!this.enabled || this.transcribing) return;
        this.reserveStatusSlot();
        if (this.gpuCrashed) {
            // A new user-initiated start may retry, but it uses the same resolved
            // model/backend unless the user changed Settings first.
            Logger.warn('[Whisper] Retrying the selected execution plan after a prior device failure');
            this.gpuCrashed = false;
        }
        this.clearIdleUnloadTimer();

        const audio = getAudioElement();
        if (!audio) {
            this.dispatchError(I18n.t('whisperNoAudioSource'));
            return;
        }

        // Prefer bridge track info — audio element may still have the old src after track change
        // Resolve blob URLs to original URLs (AudioCache may have mutated track properties)
        const bridgeTrack = this.bridge.currentTrack;
        const audioSrc = audio.currentSrc || audio.src || null;
        const rawSrc = this.resolveTrackUrl(bridgeTrack) || audioSrc;
        const src = rawSrc ? this.resolveOriginalUrl(rawSrc) : null;
        if (!src) {
            this.dispatchError(I18n.t('whisperNoAudioSource'));
            return;
        }
        const settings = Object.freeze({ ...this.getWhisperSettings() });

        // Each start owns a unique generation. A superseded download or decode
        // may still settle after abort (not every userscript transport can be
        // cancelled), but it must never mutate or stop the newer run.
        const startGeneration = ++this.transcriptionGeneration;
        this.transcribing = true;
        // Only a real run takes ownership of an explicit preparation. Failed
        // starts with no usable audio must still release the prepared worker
        // as soon as its browser-cache download completes.
        this.manualModelPreparation = false;
        EventBus.emit('whisper:transcribing', { active: true });
        this.setButtonsActive(true);
        this.dispatchProgress(I18n.t('whisperInit'), 0, 'loading');

        const rawTrackId = bridgeTrack?.hash || this.resolveTrackUrl(bridgeTrack) || src;
        this.currentTrackSrc = this.resolveOriginalUrl(rawTrackId);
        this.audio = audio;
        const workId = this.bridge.currentWorkId;
        this.autoTranscribeWorkId = workId || null;
        AppStore.setWhisperState({
            currentTrackSrc: src,
            isTranscribing: true,
            stage: 'loading',
            model: displayModelName(settings.model),
            backend: settings.backend,
            processedSeconds: 0,
            processedThroughSeconds: 0,
            skippedSeconds: 0,
            totalSeconds: Number.isFinite(audio.duration) ? audio.duration : 0,
            playbackSeconds: audio.currentTime || 0,
            backlogSeconds: audio.currentTime || 0,
            pendingChunks: 0,
            timingQuality: null,
        });
        this.segments = [];
        this.loggedTranscriptKeys.clear();
        this.lastSegmentEnd = 0;
        this.clearChunkTracking({ resetRecovery: true, resetChunkCounter: true });
        this.consecutiveInferenceTimeouts = 0;
        this.finalizeOnIdle = false;
        this.resetTranslationAheadState();
        this.pcmBuffer = null;
        this.pcmSourceUrl = null;
        this.pcmDuration = 0;
        this.pcmBufferStartTime = 0;
        this.pcmSampleLength = 0;
        this.liveCaptureEnded = false;
        this.transcribedUpTo = 0;
        this.processedRanges = [];
        this.unavailableRanges = [];
        this.coverageOrigin = 0;
        this.runtimeProgressOrigin = 0;
        this.throughputRatio = null;
        this.inferenceDurationEwmaMs = null;
        this.lastPersistAt = 0;
        this.droppedBufferSeconds = 0;
        this.timingQuality = null;

        this.activeRunSettings = settings;
        this.currentCacheSource = src;
        this.currentCacheIdentity = this.buildCacheIdentity(src, settings);
        this.currentCacheKey = this.buildCacheKey(src, settings);

        let hasCachedCheckpoint = false;
        if (settings.cacheTranscripts) {
            const cached = this.sanitizeCachedTranscript(
                SharedCache.get<CachedTranscript>(this.currentCacheKey),
                this.currentCacheKey,
            );
            if (cached) {
                // Verify the cached transcript's source identity matches ours.
                // hashString is 32-bit, so collisions are theoretically possible.
                // Old cache entries (pre-Feb 2026) won't have sourceIdentity — accept them.
                if (cached.sourceIdentity && cached.sourceIdentity !== this.currentCacheIdentity) {
                    Logger.warn('[Whisper] Cache key collision detected! Ignoring stale cache.', {
                        expected: this.currentCacheIdentity,
                        cached: cached.sourceIdentity,
                    });
                } else {
                    hasCachedCheckpoint = true;
                    Logger.debug('[Whisper] Using cached transcript:', { segments: cached.segments.length, complete: !!cached.complete });
                    this.hydrateCachedTranscript(cached);
                    if (cached.segments.length > 0) {
                        this.logNewTranscriptSegments('cache');
                        this.updateTranscriptIndex(this.currentCacheKey, cached);
                        this.emitCachedTranscriptUpdate(cached, settings.language);
                    }
                    if (cached.complete) {
                        EventBus.emit('whisper:complete', { text: cached.text });
                        this.stopTranscription('cache-hit');
                        return;
                    }
                    // Durable cache continuation always fills the first
                    // whole-track gap. coverageOrigin remains a session-only
                    // progress anchor and must not make a mid-track run final.
                    const resumeAt = getWhisperContiguousEnd(
                        this.processedRanges,
                        0,
                    );
                    Logger.debug('[Whisper] Cache incomplete, continuing transcription from', resumeAt.toFixed(1) + 's');
                    this.transcribedUpTo = Math.max(0, resumeAt - 2);
                    this.lastTranslatedSegmentCount = this.segments.length;
                    this.translateAheadUpTo = this.lastSegmentEnd;
                }
            }
        }

        const cacheTranscribedUpTo = this.transcribedUpTo; // 0 if no cache, >0 if partial

        // Load the model while audio becomes available. Previously model startup
        // waited behind a full-file download/decode, which looked permanently stuck
        // on long tracks and low-resource machines.
        this.initWorker(settings);

        audio.addEventListener('seeking', this.handleSeek);
        audio.addEventListener('pause', this.handlePause);
        audio.addEventListener('play', this.handlePlay);
        audio.addEventListener('ended', this.handleEnded);

        const fallbackSource = this.resolveFallbackAudioSource(bridgeTrack, src);
        const trackUrl = fallbackSource.url;
        const preferDecodedLowQuality = fallbackSource.preferBoundedStreaming;

        // A host-provided low-quality track is small enough for the bounded
        // compatibility reader and gives Whisper a durable, seekable timeline.
        // Keep live PCM attached while it downloads so a transport failure can
        // continue immediately without losing the audio heard in the meantime.
        const liveCaptureStandby = preferDecodedLowQuality
            ? this.startLiveAudioCapture(
                audio,
                startGeneration,
                cacheTranscribedUpTo,
                hasCachedCheckpoint,
            )
            : false;

        // Without a bounded low-quality source, prefer PCM from the playing
        // element. Unknown and large full-quality files must never trigger an
        // unbounded background download.
        if (!preferDecodedLowQuality && this.startLiveAudioCapture(
            audio,
            startGeneration,
            cacheTranscribedUpTo,
            hasCachedCheckpoint,
        )) {
            this.startProcessingLoop();
            this.dispatchProgress(I18n.t('whisperTranscribing'), 0, 'transcribing');
            Logger.debug('[Whisper] Live transcription started.', { src, settings });
            return;
        }

        if (this.isHlsUrl(trackUrl)) {
            Logger.warn('[Whisper] HLS streams are not supported for transcription:', trackUrl);
            this.stopTranscription('hls-not-supported');
            this.dispatchError(I18n.t('whisperHlsWarning'));
            return;
        }

        this.dispatchProgress(I18n.t('whisperFetchingAudio'), 0, 'loading');
        // Create a fresh AbortController so handleTrackChange can cancel this download
        this.abortFetch();
        const fetchController = new AbortController();
        this.fetchAbortController = fetchController;
        try {
            const pcmBuffer = await this.fetchAndDecodeAudio(
                trackUrl,
                fetchController.signal,
                fallbackSource.knownSizeBytes,
                fallbackSource.allowUnknownSize,
                fallbackSource.preferBoundedStreaming,
            );

            if (!this.isCurrentFetch(startGeneration, fetchController)) {
                Logger.debug('[Whisper] Ignoring decoded audio from a superseded transcription');
                return;
            }

            if (liveCaptureStandby) this.stopLiveAudioCapture();
            this.pcmBuffer = pcmBuffer;
            this.pcmSourceUrl = trackUrl;
            this.pcmBufferStartTime = 0;
            this.pcmSampleLength = pcmBuffer.length;
            this.pcmDuration = this.pcmBuffer.length / TARGET_SAMPLE_RATE;
            if (hasCachedCheckpoint) {
                // A partial checkpoint resumes contiguously even when playback
                // has moved far ahead while the page was closed.
                this.transcribedUpTo = Math.min(this.pcmDuration, cacheTranscribedUpTo);
                Logger.debug('[Whisper] Restored cache continuation point:', cacheTranscribedUpTo.toFixed(1) + 's');
            } else {
                // Without a checkpoint, backfill a bounded opening window so
                // model load latency does not drop the current conversation.
                this.transcribedUpTo = Math.max(
                    0,
                    Math.min(this.pcmDuration, audio.currentTime - INITIAL_BACKFILL_SEC),
                );
            }
            this.runtimeProgressOrigin = this.transcribedUpTo;

            Logger.debug('[Whisper] Audio decoded:', {
                duration: this.pcmDuration.toFixed(1) + 's',
                samples: this.pcmBuffer.length,
                startFrom: this.transcribedUpTo.toFixed(1) + 's',
            });
        } catch (err) {
            if (!this.isCurrentFetch(startGeneration, fetchController)) {
                Logger.debug('[Whisper] Ignoring fetch/decode failure from a superseded transcription');
                return;
            }
            // AbortError means track changed while downloading — not a real error
            if (err instanceof DOMException && err.name === 'AbortError') {
                Logger.debug('[Whisper] Audio fetch aborted (track changed)');
                this.stopTranscription('fetch-aborted');
                return;
            }
            if (liveCaptureStandby && this.liveCaptureActive && this.pcmBuffer) {
                Logger.warn('[Whisper] Bounded low-quality decode failed; continuing from buffered live audio', err);
                this.startProcessingLoop();
                this.dispatchProgress(I18n.t('whisperTranscribing'), 0, 'transcribing');
                return;
            }
            if (hasCachedCheckpoint
                && this.resumeLiveCaptureWithExplicitGap(
                    audio,
                    startGeneration,
                    cacheTranscribedUpTo,
                )) {
                Logger.warn('[Whisper] Contiguous decode resume was unavailable; continuing live with an explicit gap', err);
                this.startProcessingLoop();
                return;
            }
            Logger.error('[Whisper] Failed to fetch and decode audio:', err);
            this.stopTranscription('fetch-failed');
            const message = err instanceof Error ? err.message : String(err);
            this.dispatchError(I18n.format('whisperTranscriptionError', { message }));
            return;
        } finally {
            if (this.fetchAbortController === fetchController) {
                this.fetchAbortController = null;
            }
        }

        this.startProcessingLoop();

        this.dispatchProgress(I18n.t('whisperTranscribing'), 0, 'transcribing');
        Logger.debug('[Whisper] Transcription started.', { src, settings });
    }

    private stopTranscription(reason: string): void {
        if (!this.transcribing) return;
        Logger.debug('[Whisper] Stopping transcription:', reason);

        const shouldFinalize = this.finalizeOnIdle;
        this.transcribing = false;
        EventBus.emit('whisper:transcribing', { active: false });
        this.finalizeOnIdle = false;
        this.clearModelLoadTimer();
        this.clearAutoStartTimer();
        // A poisoned Firefox WebGPU session may be waiting for its bounded
        // reclamation cooldown with no worker or pending chunk left to cancel.
        // Turning transcription off must also cancel that deferred exact-plan
        // restart; otherwise the timer can resurrect a model after the user
        // explicitly stopped the run.
        this.clearWorkerRestartTimer();
        this.abortFetch();
        this.updateButtonsAfterStop(reason);
        this.clearStatus();
        this.cancelActiveWorker(reason);
        this.clearChunkTracking({ resetRecovery: true, resetChunkCounter: false });
        this.loggedTranscriptKeys.clear();
        AppStore.setWhisperState({
            isTranscribing: false,
            isLoadingModel: false,
            progress: 0,
            progressMessage: '',
            currentTrackSrc: this.currentTrackSrc,
            stage: reason === 'cache-hit' ? 'complete' : 'idle',
            pendingChunks: 0,
        });

        this.detachAudioListeners();
        this.clearSeekTimers();
        this.stopProcessingLoop();
        this.stopLiveAudioCapture();
        this.flushCacheCheckpoint(shouldFinalize);
        this.resetPcmRuntime();
        this.processedRanges = [];
        this.unavailableRanges = [];
        this.coverageOrigin = 0;
        this.runtimeProgressOrigin = 0;
        this.throughputRatio = null;
        this.inferenceDurationEwmaMs = null;
        this.activeRunSettings = null;
        this.scheduleIdleUnload();
    }

    private updateButtonsAfterStop(reason: string): void {
        const keepActive = this.autoTranscribeWorkId
            && (reason === 'track-change' || reason === 'cache-hit');
        if (!keepActive) this.setButtonsActive(false);
    }

    private cancelActiveWorker(reason: string): void {
        // Transformers inference cannot be cancelled inside a running Worker.
        if (this.workerInitPending || this.pendingChunks > 0) {
            this.resetWorker(`cancel-active-${reason}`);
        }
    }

    private clearSeekTimers(): void {
        if (this.seekDebounceTimer) clearTimeout(this.seekDebounceTimer);
        if (this.seekingRafId) cancelAnimationFrame(this.seekingRafId);
        this.seekDebounceTimer = null;
        this.seekingRafId = 0;
        this.seekInProgress = false;
        this.restartWorkerAfterSeek = false;
    }

    private releasePcmBuffer(): void {
        this.pcmBuffer = null;
        this.pcmSourceUrl = null;
        this.pcmDuration = 0;
        this.pcmBufferStartTime = 0;
        this.pcmSampleLength = 0;
    }

    private resetPcmRuntime(): void {
        this.releasePcmBuffer();
        this.transcribedUpTo = 0;
        this.droppedBufferSeconds = 0;
    }

    private isCurrentFetch(generation: number, controller: AbortController): boolean {
        return this.transcribing
            && this.transcriptionGeneration === generation
            && this.fetchAbortController === controller;
    }

    private detachAudioListeners(): void {
        if (!this.audio) return;
        this.audio.removeEventListener('seeking', this.handleSeek);
        this.audio.removeEventListener('pause', this.handlePause);
        this.audio.removeEventListener('play', this.handlePlay);
        this.audio.removeEventListener('ended', this.handleEnded);
    }

    private scheduleIdleUnload(): void {
        this.clearIdleUnloadTimer();
        // Don't unload if auto-transcribe is pending (will start again on next track)
        if (this.autoTranscribeWorkId) return;
        const settings = this.getWhisperSettings();
        this.idleUnloadTimer = window.setTimeout(() => {
            if (!this.transcribing && this.worker) {
                Logger.log('[Whisper] Idle timeout reached, unloading model to free memory');
                this.resetWorker('idle-unload');
            }
        }, settings.idleUnloadMs);
    }

    private clearIdleUnloadTimer(): void {
        if (this.idleUnloadTimer) {
            clearTimeout(this.idleUnloadTimer);
            this.idleUnloadTimer = null;
        }
    }

    private clearWorkerRestartTimer(): void {
        if (this.workerRestartTimer !== null) {
            clearTimeout(this.workerRestartTimer);
            this.workerRestartTimer = null;
        }
        this.deferredWorkerSettings = null;
    }

    private clearChunkTracking(options?: { resetRecovery?: boolean; resetChunkCounter?: boolean }): void {
        const resetRecovery = options?.resetRecovery ?? true;
        const resetChunkCounter = options?.resetChunkCounter ?? false;
        this.pendingChunks = 0;
        this.workerQueueSaturated = false;
        this.chunkSendTimes.clear();
        this.chunkGenerations.clear();
        this.chunkOffsets.clear();
        this.chunkAdvances.clear();
        this.chunkWindowLengths.clear();
        this.chunkStartedAt.clear();
        this.chunkLastActivity.clear();
        this.provisionalChunkText.clear();
        this.hasWorkerChunkActivity = false;
        if (resetRecovery) {
            this.chunkStallRecoveryCount = 0;
            this.lastChunkStallRecoveryAt = 0;
        }
        if (resetChunkCounter) {
            this.nextChunkId = 0;
            this.droppedBufferSeconds = 0;
        }
    }

    private rewindToEarliestPendingChunk(): void {
        const pendingOffsets = Array.from(this.chunkOffsets.values())
            .filter((offset): offset is number => Number.isFinite(offset));
        if (pendingOffsets.length === 0) return;

        const earliestPendingOffset = Math.min(...pendingOffsets);
        const requestedResume = Math.min(this.transcribedUpTo, earliestPendingOffset);
        this.transcribedUpTo = this.clampResumeToAvailablePcm(requestedResume).resumeFrom;
        Logger.debug('[Whisper] Preserving unfinished audio across worker reset', {
            pendingChunks: pendingOffsets.length,
            resumeFrom: this.transcribedUpTo,
        });
    }

    private isCurrentChunkMessage(chunkId?: number): boolean {
        if (typeof chunkId !== 'number') return true;
        if (!this.chunkSendTimes.has(chunkId)) return false;
        return this.chunkGenerations.get(chunkId) === this.transcriptionGeneration;
    }

    private markChunkActivity(chunkId?: number): void {
        if (typeof chunkId === 'number') {
            this.chunkLastActivity.set(chunkId, performance.now());
        }
        this.hasWorkerChunkActivity = true;
    }

    private markChunkStarted(chunkId?: number): void {
        if (typeof chunkId !== 'number' || !this.isCurrentChunkMessage(chunkId)) return;
        const now = performance.now();
        this.chunkStartedAt.set(chunkId, now);
        this.chunkLastActivity.set(chunkId, now);
    }

    private recordChunkThroughput(startedAt: number | undefined, advanceSeconds: number | undefined): void {
        if (!Number.isFinite(startedAt) || !Number.isFinite(advanceSeconds) || Number(advanceSeconds) <= 0) return;
        const elapsedSeconds = Math.max(0.001, (performance.now() - Number(startedAt)) / 1_000);
        const sample = Math.min(20, Number(advanceSeconds) / elapsedSeconds);
        this.throughputRatio = this.throughputRatio === null
            ? sample
            : this.throughputRatio * 0.65 + sample * 0.35;
    }

    private recordInferenceDuration(observedDurationMs: number | null | undefined): void {
        this.inferenceDurationEwmaMs = updateWhisperInferenceDurationEwma(
            this.inferenceDurationEwmaMs,
            Number(observedDurationMs),
        );
    }

    private dropChunk(chunkId?: number): void {
        this.pendingChunks = Math.max(0, this.pendingChunks - 1);
        if (typeof chunkId !== 'number') return;
        this.chunkSendTimes.delete(chunkId);
        this.chunkGenerations.delete(chunkId);
        this.chunkOffsets.delete(chunkId);
        this.chunkAdvances.delete(chunkId);
        this.chunkWindowLengths.delete(chunkId);
        this.chunkStartedAt.delete(chunkId);
        this.chunkLastActivity.delete(chunkId);
        this.provisionalChunkText.delete(chunkId);
    }

    private emitProvisionalChunkUpdate(chunkId: number | undefined, partialText: string | undefined): void {
        if (typeof chunkId !== 'number' || !this.transcribing || !this.isCurrentChunkMessage(chunkId)) return;
        const generation = this.chunkGenerations.get(chunkId);
        if (generation !== this.transcriptionGeneration) return;

        const text = sanitizeWhisperText(partialText);
        if (!text) return;
        const previous = this.provisionalChunkText.get(chunkId);
        if (previous?.generation === generation && previous.text === text) return;

        const offset = this.chunkOffsets.get(chunkId);
        const advance = this.chunkAdvances.get(chunkId);
        if (!Number.isFinite(offset) || !Number.isFinite(advance) || Number(advance) <= 0) return;
        const chunkStart = Math.max(0, Number(offset));
        const chunkEnd = chunkStart + Number(advance);
        const availableEnd = this.pcmDuration > chunkStart
            ? Math.min(chunkEnd, this.pcmDuration)
            : chunkEnd;
        // Finalized timestamps always win. The provisional lane starts after
        // existing coverage so consumers never see overlapping duplicate rows.
        const safeStart = Math.max(chunkStart, this.lastSegmentEnd);
        if (availableEnd <= safeStart) return;

        this.provisionalChunkText.set(chunkId, { generation, text });
        const provisional: WhisperSegment = {
            start: safeStart,
            end: availableEnd,
            text,
        };
        EventBus.emit('whisper:update', {
            text,
            // Deliberately do not merge this segment into this.segments.
            // LearnerMode can display/pre-translate the event payload while
            // cache persistence remains finalized-timestamp-only.
            segments: [...this.segments, provisional].sort((a, b) => a.start - b.start),
            final: false,
            sourceLanguageHint: getWhisperSourceLanguageHint(this.getExecutionSettings().language),
            outputLanguageHint: getWhisperOutputLanguageHint(this.getExecutionSettings()),
            chunkIndex: chunkId,
            live: true,
            source: 'heartbeat',
            timingQuality: this.timingQuality || 'segment',
        });
    }

    private resetState(reason: string): void {
        Logger.debug('[Whisper] Reset state:', reason);
        this.transcriptionGeneration++;
        this.clearCacheCheckpointTimer();
        this.clearChunkTracking({ resetRecovery: true, resetChunkCounter: true });
        this.lastSegmentEnd = 0;
        this.segments = [];
        this.loggedTranscriptKeys.clear();
        this.currentCacheKey = null;
        this.currentCacheIdentity = null;
        this.currentCacheSource = null;
        this.activeRunSettings = null;
        this.finalizeOnIdle = false;
        this.modelLoadingProgress.clear();
        this.resetTranslationAheadState();
        this.stopLiveAudioCapture();
        this.pcmBuffer = null;
        this.pcmSourceUrl = null;
        this.pcmDuration = 0;
        this.pcmBufferStartTime = 0;
        this.pcmSampleLength = 0;
        this.transcribedUpTo = 0;
        this.processedRanges = [];
        this.unavailableRanges = [];
        this.coverageOrigin = 0;
        this.runtimeProgressOrigin = 0;
        this.throughputRatio = null;
        this.inferenceDurationEwmaMs = null;
        this.droppedBufferSeconds = 0;
        this.timingQuality = null;
        this.stopProcessingLoop();
        this.clearStatus();
    }

    // ------------------------------------------------------------------------
    // URL resolution
    // ------------------------------------------------------------------------

    private resolveLowQualityTrackUrl(track?: PlayerTrack): string | null {
        if (!track) return null;
        return track.streamLowQualityUrl || track.stream_low_quality_url || null;
    }

    private resolveFullQualityTrackUrl(track?: PlayerTrack): string | null {
        if (!track) return null;
        return track.mediaStreamUrl
            || track.media_stream_url
            || track.stream_url
            || track.src
            || track.url
            || track.mediaDownloadUrl
            || track.media_download_url
            || track.file_url
            || null;
    }

    private resolveTrackUrl(track: PlayerTrack | undefined = this.bridge.currentTrack): string | null {
        if (!track) return null;
        // Playback/stream URLs must win over download URLs. Runtime hosts use
        // both camelCase and snake_case shapes depending on deployment/version.
        return this.resolveLowQualityTrackUrl(track) || this.resolveFullQualityTrackUrl(track);
    }

    private getKnownTrackSize(track?: PlayerTrack): number | null {
        const size = Number(track?.size);
        return Number.isFinite(size) && size > 0 ? size : null;
    }

    private resolveFallbackAudioSource(track: PlayerTrack | undefined, defaultUrl: string): WhisperAudioFallbackSource {
        const lowQualityUrl = this.resolveLowQualityTrackUrl(track);
        if (lowQualityUrl) {
            return {
                url: lowQualityUrl,
                knownSizeBytes: null,
                allowUnknownSize: true,
                preferBoundedStreaming: true,
            };
        }
        return {
            url: this.resolveFullQualityTrackUrl(track) || defaultUrl,
            knownSizeBytes: this.getKnownTrackSize(track),
            allowUnknownSize: false,
            preferBoundedStreaming: false,
        };
    }

    private canUseLiveAudioCapture(audio: HTMLAudioElement): boolean {
        if (audio.paused || audio.ended) return false;
        if (DeviceCapabilities.profile.isMobile || typeof AudioContext === 'undefined') return false;
        if (hasSharedSourceNode(audio)) return true;
        if (AudioCache.hasTrustedCorsPlayback(audio)) return true;

        const currentSource = audio.currentSrc || audio.src;
        if (!currentSource) return false;
        try {
            const parsed = new URL(currentSource, window.location.href);
            if (parsed.protocol === 'blob:') return true;
            if ((parsed.protocol === 'http:' || parsed.protocol === 'https:')
                && parsed.origin === window.location.origin) return true;
            // crossOrigin="anonymous" requests CORS but does not prove the
            // response supplied ACAO. Creating a new MediaElementSource for a
            // tainted response can mandate silence, so only reuse a source that
            // another feature has already established (handled above).
            return false;
        } catch {
            return false;
        }
    }

    private startLiveAudioCapture(
        audio: HTMLAudioElement,
        generation: number,
        cacheContinuationTime: number,
        hasCachedCheckpoint = false,
    ): boolean {
        this.stopLiveAudioCapture();
        if (!this.canUseLiveAudioCapture(audio)) return false;

        const startTime = Math.max(0, Number.isFinite(audio.currentTime) ? audio.currentTime : 0);
        if (hasCachedCheckpoint && cacheContinuationTime < startTime - 1) {
            Logger.debug('[Whisper] Partial cache is behind playback; using decoded audio for contiguous resume', {
                cacheContinuationTime,
                playbackTime: startTime,
            });
            return false;
        }
        this.liveCaptureActive = true;
        this.liveCaptureEnded = audio.ended;
        this.resetLivePcmBuffer(startTime, Math.max(startTime, cacheContinuationTime));

        const tap = connectAudioPcmTap(audio, {
            tag: 'Whisper',
            targetSampleRate: TARGET_SAMPLE_RATE,
            onData: (samples) => this.handleLivePcm(samples, audio, generation),
        });

        if (!tap) {
            this.liveCaptureActive = false;
            this.pcmBuffer = null;
            this.pcmDuration = 0;
            this.pcmSampleLength = 0;
            return false;
        }

        this.liveCaptureCleanup = tap.disconnect;
        Logger.debug('[Whisper] Attached bounded live PCM capture', {
            startTime,
            sampleRate: TARGET_SAMPLE_RATE,
            maxBufferedSeconds: MAX_LIVE_PCM_SECONDS,
        });
        return true;
    }

    private resumeLiveCaptureWithExplicitGap(
        audio: HTMLAudioElement,
        generation: number,
        cacheContinuationTime: number,
    ): boolean {
        if (!this.canUseLiveAudioCapture(audio)) return false;
        const gapStart = Math.max(0, cacheContinuationTime);
        if (!this.startLiveAudioCapture(audio, generation, 0)) return false;

        const droppedSeconds = Math.max(0, audio.currentTime - gapStart);
        if (droppedSeconds > 0) {
            this.unavailableRanges = addWhisperCoverage(
                this.unavailableRanges,
                gapStart,
                audio.currentTime,
            );
            this.droppedBufferSeconds += droppedSeconds;
            this.reportLiveLag('capture-buffer-trim', droppedSeconds);
        }
        return true;
    }

    private handleLivePcm(samples: Float32Array, audio: HTMLAudioElement, generation: number): void {
        if (!this.liveCaptureActive
            || !this.transcribing
            || this.transcriptionGeneration !== generation
            || this.audio !== audio
            || audio.paused
            || audio.ended
            || audio.seeking) return;
        this.appendLivePcm(samples);
    }

    private stopLiveAudioCapture(): void {
        const cleanup = this.liveCaptureCleanup;
        this.liveCaptureCleanup = null;
        this.liveCaptureActive = false;
        this.liveCaptureEnded = false;
        if (cleanup) {
            try { cleanup(); } catch { /* already detached */ }
        }
    }

    private resetLivePcmBuffer(startTime: number, cursorTime = startTime): void {
        this.pcmBufferStartTime = Math.max(0, startTime);
        this.pcmDuration = this.pcmBufferStartTime;
        this.pcmSampleLength = 0;
        this.pcmBuffer = new Float32Array(INITIAL_LIVE_PCM_SECONDS * TARGET_SAMPLE_RATE);
        this.pcmSourceUrl = null;
        this.transcribedUpTo = Math.max(this.pcmBufferStartTime, cursorTime);
        this.runtimeProgressOrigin = this.pcmBufferStartTime;
        if (this.processedRanges.length === 0) {
            this.coverageOrigin = this.pcmBufferStartTime;
        }
        this.droppedBufferSeconds = 0;
        this.finalizeOnIdle = false;
        this.liveCaptureEnded = false;
        // A full 29s window would otherwise have to fill before anything can be
        // shown — after start and after every scrub. Emit one short window
        // first so a caption appears promptly.
        this.bootstrapWindowPending = true;
    }

    private appendLivePcm(samples: Float32Array): void {
        if (!this.liveCaptureActive || samples.length === 0 || !this.pcmBuffer) return;

        const maxSamples = MAX_LIVE_PCM_SECONDS * TARGET_SAMPLE_RATE;
        let incoming = samples;
        if (incoming.length > maxSamples) incoming = incoming.subarray(incoming.length - maxSamples);

        let unqueuedDropSeconds = 0;
        const requiredDrop = Math.max(0, this.pcmSampleLength + incoming.length - maxSamples);
        if (requiredDrop > 0) {
            // Trim in batches so a full buffer does not shift ~11 MB on every
            // 4096-sample callback.
            const trimBatch = LIVE_PCM_TRIM_SECONDS * TARGET_SAMPLE_RATE;
            const droppedSamples = Math.min(this.pcmSampleLength, Math.max(requiredDrop, trimBatch));
            const previousCursor = this.transcribedUpTo;
            this.pcmBuffer.copyWithin(0, droppedSamples, this.pcmSampleLength);
            this.pcmSampleLength -= droppedSamples;
            this.pcmBufferStartTime += droppedSamples / TARGET_SAMPLE_RATE;
            // The bounded live window cannot retain audio forever. If inference
            // has not even queued the trimmed range, expose that gap before
            // advancing the cursor instead of silently pretending it completed.
            unqueuedDropSeconds = Math.max(0, this.pcmBufferStartTime - previousCursor);
            this.transcribedUpTo = Math.max(this.transcribedUpTo, this.pcmBufferStartTime);
        }

        const required = this.pcmSampleLength + incoming.length;
        if (this.pcmBuffer.length < required) {
            let capacity = Math.max(this.pcmBuffer.length, TARGET_SAMPLE_RATE);
            while (capacity < required) capacity = Math.min(maxSamples, capacity * 2);
            const expanded = new Float32Array(capacity);
            expanded.set(this.pcmBuffer.subarray(0, this.pcmSampleLength));
            this.pcmBuffer = expanded;
        }

        this.pcmBuffer.set(incoming, this.pcmSampleLength);
        this.pcmSampleLength += incoming.length;
        this.pcmDuration = this.pcmBufferStartTime + this.pcmSampleLength / TARGET_SAMPLE_RATE;
        if (unqueuedDropSeconds > 0) {
            this.unavailableRanges = addWhisperCoverage(
                this.unavailableRanges,
                this.pcmBufferStartTime - unqueuedDropSeconds,
                this.pcmBufferStartTime,
            );
            this.droppedBufferSeconds += unqueuedDropSeconds;
            this.reportLiveLag('capture-buffer-trim', unqueuedDropSeconds);
        }
    }

    private reportLiveLag(reason: string, droppedSeconds = 0): void {
        const total = Math.max(this.pcmDuration, this.audio?.currentTime || 0);
        const playback = this.audio?.currentTime || 0;
        const coverage = summarizeWhisperCoverage({
            origin: this.runtimeProgressOrigin,
            processed: this.processedRanges,
            unavailable: this.unavailableRanges,
        }, playback, total);
        const message = reason === 'capture-buffer-trim' && droppedSeconds > 0
            ? I18n.format('whisperLagDropped', {
                seconds: Math.max(1, Math.ceil(droppedSeconds)),
            })
            : I18n.format('whisperChunkProgress', {
                current: Math.round(coverage.processedSeconds),
                total: Math.round(total),
            });
        Logger.warn('[Whisper] Live transcription is behind playback', {
            reason,
            droppedSeconds: Math.round(droppedSeconds * 100) / 100,
            droppedBufferSeconds: Math.round(this.droppedBufferSeconds * 100) / 100,
            processedThrough: coverage.processedThroughSeconds,
            availableUpTo: this.pcmDuration,
        });
        const settings = this.getExecutionSettings();
        this.dispatchProgress(message, 0, 'transcribing', {
            stage: 'behind',
            model: displayModelName(settings.model),
            backend: settings.backend,
            processedSeconds: coverage.processedSeconds,
            processedThroughSeconds: coverage.processedThroughSeconds,
            skippedSeconds: coverage.skippedSeconds,
            totalSeconds: total,
            playbackSeconds: playback,
            backlogSeconds: coverage.backlogSeconds,
            pendingChunks: this.pendingChunks,
            timingQuality: this.timingQuality,
        });
    }

    /**
     * Resume cursors can point behind the bounded live PCM window when a slow
     * inference is replaced after capture has already trimmed old samples.
     * That audio is no longer retryable, so make the loss explicit instead of
     * silently presenting the clamped gap as transcribed.
     */
    private clampResumeToAvailablePcm(requestedResume: number): {
        resumeFrom: number;
        droppedSeconds: number;
    } {
        const normalizedResume = Number.isFinite(requestedResume)
            ? Math.max(0, requestedResume)
            : this.pcmBufferStartTime;
        const droppedSeconds = Math.max(0, this.pcmBufferStartTime - normalizedResume);
        if (droppedSeconds > 0) {
            this.unavailableRanges = addWhisperCoverage(
                this.unavailableRanges,
                normalizedResume,
                this.pcmBufferStartTime,
            );
            this.droppedBufferSeconds += droppedSeconds;
            this.reportLiveLag('capture-buffer-trim', droppedSeconds);
        }
        return {
            resumeFrom: Math.max(normalizedResume, this.pcmBufferStartTime),
            droppedSeconds,
        };
    }

    private isHlsUrl(url: string): boolean {
        return /\.m3u8($|\?)/i.test(url) || /\/hls\//i.test(url);
    }

    private isTrustedPlaybackHost(hostname: string): boolean {
        const host = hostname.toLowerCase();
        return host === 'asmr.one'
            || host === 'www.asmr.one'
            || host.endsWith('.asmr.one')
            || host === 'asmr-100.com'
            || host === 'asmr-200.com'
            || host === 'asmr-300.com'
            || host === 'api.asmr.one'
            || host === 'api.asmr-100.com'
            || host === 'api.asmr-200.com'
            || host === 'api.asmr-300.com';
    }

    private shouldPreferGmRequestForAudio(url: string): boolean {
        try {
            const parsed = new URL(url, window.location.href);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

            const crossOrigin = parsed.origin !== window.location.origin;
            if (!crossOrigin) return false;

            const path = parsed.pathname.toLowerCase();
            const hasMediaExtension = /\.(mp3|wav|m4a|flac|ogg|aac|opus)(?:$|\?)/i.test(path);
            const looksStaticDownload = path.includes('/download/') || hasMediaExtension;
            const trustedHost = this.isTrustedPlaybackHost(parsed.hostname);

            return looksStaticDownload || !trustedHost;
        } catch {
            return false;
        }
    }

    // ------------------------------------------------------------------------
    // Fetch + decode (uses AudioCache to avoid re-downloading)
    // ------------------------------------------------------------------------

    /**
     * Resolve a blob: URL back to the original source URL via AudioCache's objectUrls map.
     * This handles the case where AudioCache has intercepted the player and replaced the
     * track's URLs with blob: URLs.
     */
    private resolveOriginalUrl(url: string): string {
        if (!url.startsWith('blob:')) return url;
        for (const [sourceUrl, blobUrl] of AudioCache.objectUrls.entries()) {
            if (blobUrl === url) {
                Logger.debug('[Whisper] Resolved blob URL to original:', sourceUrl);
                return sourceUrl;
            }
        }
        return url;
    }

    private assertFallbackAudioSize(size: number | null | undefined): void {
        if (!Number.isFinite(size) || Number(size) <= 0 || Number(size) > MAX_FALLBACK_AUDIO_BYTES) {
            throw new AudioFallbackLimitError(I18n.format('whisperLiveCaptureFallbackLimit', {
                max: Math.round(MAX_FALLBACK_AUDIO_BYTES / 1024 / 1024),
            }));
        }
    }

    private async readResponseArrayBufferBounded(response: Response, signal?: AbortSignal): Promise<ArrayBuffer> {
        const contentLengthHeader = response.headers.get('content-length');
        const contentLength = contentLengthHeader === null ? null : Number(contentLengthHeader);
        if (contentLength !== null && Number.isFinite(contentLength) && contentLength > 0) {
            this.assertFallbackAudioSize(contentLength);
        }

        if (!response.body) {
            // Without a streaming body there is no way to abort at the byte
            // cap, so require a trustworthy Content-Length before allocating.
            this.assertFallbackAudioSize(contentLength);
            const blob = await response.blob();
            this.assertFallbackAudioSize(blob.size);
            return blob.arrayBuffer();
        }

        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        const startedAt = performance.now();
        try {
            while (true) {
                if (signal?.aborted) throw new DOMException('Download aborted (track changed)', 'AbortError');
                const totalRemainingMs = BOUNDED_AUDIO_STREAM_TOTAL_MS - (performance.now() - startedAt);
                if (totalRemainingMs <= 0) throw new Error(I18n.t('whisperFetchAudioFailed'));
                const readTimeoutMs = Math.min(BOUNDED_AUDIO_STREAM_INACTIVITY_MS, totalRemainingMs);
                const { done, value } = await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve, reject) => {
                    const timer = window.setTimeout(
                        () => reject(new Error(I18n.t('whisperFetchAudioFailed'))),
                        readTimeoutMs,
                    );
                    reader.read().then(
                        (result) => {
                            clearTimeout(timer);
                            resolve(result);
                        },
                        (error) => {
                            clearTimeout(timer);
                            reject(error);
                        },
                    );
                });
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                total += value.byteLength;
                this.assertFallbackAudioSize(total);
                chunks.push(value);
            }
        } catch (error) {
            try { await reader.cancel(); } catch { /* already closed */ }
            throw error;
        }

        const combined = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            combined.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return combined.buffer;
    }

    private async fetchAndDecodeAudio(
        url: string,
        signal?: AbortSignal,
        knownSizeBytes?: number | null,
        allowUnknownSize = false,
        preferBoundedStreaming = false,
    ): Promise<Float32Array> {
        let arrayBuffer: ArrayBuffer | null = null;

        // Resolve blob: URLs back to original source URLs for cache lookups and downloads
        const originalUrl = this.resolveOriginalUrl(url);
        const isBlobUrl = url.startsWith('blob:');
        if (!isBlobUrl) {
            let protocol = '';
            try {
                protocol = new URL(originalUrl, window.location.href).protocol;
            } catch {
                throw new Error('Invalid audio URL');
            }
            if (protocol !== 'http:' && protocol !== 'https:') {
                throw new Error(`Unsupported audio URL protocol: ${protocol || 'unknown'}`);
            }
        }

        // 1. Try AudioCache first (player already downloaded this)
        // Timeout: getBlob can hang if StorageManager eviction holds a readwrite
        // transaction on the same IDB object store. Skip cache after 3s.
        const audioCache = this.getAudioCache();
        let blob: Blob | null = null;
        try {
            const getBlobPromise = audioCache?.getBlob(originalUrl);
            if (getBlobPromise) {
                blob = await Promise.race([
                    getBlobPromise,
                    new Promise<null>(resolve => setTimeout(() => resolve(null), 3000)),
                ]);
            }
        } catch {
            // AudioCache may not be initialized yet
        }

        if (blob) {
            this.assertFallbackAudioSize(blob.size);
            Logger.debug('[Whisper] Using AudioCache blob:', (blob.size / 1024 / 1024).toFixed(2) + 'MB');
            this.dispatchProgress(I18n.t('whisperDecodingAudio'), 50, 'loading');
            arrayBuffer = await blob.arrayBuffer();
        } else {
            // Never begin a compatibility download whose size is unknown or
            // exceeds the explicit small-file cap. The lower-quality source is
            // the sole exception to the preflight-size requirement: it is read
            // through the strictly bounded streaming reader below, which aborts
            // as soon as the same hard byte cap is exceeded.
            if (!allowUnknownSize || (knownSizeBytes !== null && knownSizeBytes !== undefined)) {
                this.assertFallbackAudioSize(knownSizeBytes);
            }
        }

        if (blob) {
            // Filled from AudioCache above.
        } else if (isBlobUrl) {
            // 2a. For blob URLs, fetch directly (gmRequest can't handle blob: protocol)
            Logger.debug('[Whisper] Fetching blob URL directly:', url);
            this.dispatchProgress(I18n.t('whisperDecodingAudio'), 10, 'loading');
            const res = await fetch(url, { signal });
            arrayBuffer = await this.readResponseArrayBufferBounded(res, signal);
        } else if (preferBoundedStreaming) {
            // The low-quality CDN response is CORS-enabled. Stream it directly
            // so an absent/misreported Content-Length can never turn into an
            // unbounded full-file allocation or a fallback to mediaDownloadUrl.
            Logger.debug('[Whisper] Streaming bounded low-quality audio:', originalUrl);
            this.dispatchProgress(I18n.t('whisperFetchingAudio'), 0, 'loading');
            const res = await fetch(originalUrl, { signal });
            if (!res.ok) throw new Error(I18n.t('whisperFetchAudioFailed'));
            arrayBuffer = await this.readResponseArrayBufferBounded(res, signal);
        } else {
            // 2b. Download audio file — try methods in order of reliability:
            //   1. bridge.axios OR gmRequest, selected by URL characteristics
            //   2. fallback to the other transport
            //   3. bare fetch (same-origin / CORS-enabled URLs only)
            Logger.debug('[Whisper] Downloading audio:', originalUrl);
            this.dispatchProgress(I18n.t('whisperDownloadingAudio'), 0, 'loading');
            const preferGmRequest = this.shouldPreferGmRequestForAudio(originalUrl);
            if (preferGmRequest) {
                Logger.debug('[Whisper] Using gmRequest-first strategy for cross-origin/static media URL');
            }

            const reportProgress = (loaded: number, total: number | null) => {
                const loadedMB = (loaded / 1024 / 1024).toFixed(1);
                if (total && total > 0) {
                    const totalMB = (total / 1024 / 1024).toFixed(1);
                    const pct = Math.round((loaded / total) * 100);
                    this.dispatchProgress(
                        I18n.format('whisperDownloadingAudio', { loaded: loadedMB, total: totalMB }),
                        Math.min(50, pct / 2),
                        'loading',
                    );
                } else if (loaded > 0) {
                    this.dispatchProgress(
                        I18n.format('whisperDownloadingAudio', { loaded: loadedMB, total: '?' }),
                        10,
                        'loading',
                    );
                }
            };

            const tryAxiosDownload = async (): Promise<ArrayBuffer> => {
                // Inactivity-based timeout: abort only if no data received for 60s
                // (a fixed timeout fails for large files that are actively downloading)
                const INACTIVITY_MS = 60_000;
                const abortController = new AbortController();
                // Propagate external abort (track change) to the download's AbortController
                const onExternalAbort = () => abortController.abort();
                signal?.addEventListener('abort', onExternalAbort);
                let inactivityReject: (err: Error) => void;
                let activityTimer: ReturnType<typeof setTimeout>;
                let limitError: AudioFallbackLimitError | null = null;
                const resetTimer = () => {
                    clearTimeout(activityTimer);
                    activityTimer = setTimeout(
                        () => {
                            abortController.abort();
                            inactivityReject(new Error(`Download stalled (no data for ${INACTIVITY_MS / 1000}s)`));
                        },
                        INACTIVITY_MS,
                    );
                };
                const inactivityGuard = new Promise<never>((_, reject) => {
                    inactivityReject = reject;
                    resetTimer();
                });
                const download = this.bridge.axios.get<ArrayBuffer>(originalUrl, {
                    responseType: 'arraybuffer',
                    timeout: 0, // disabled — we use inactivity guard instead
                    signal: abortController.signal,
                    onDownloadProgress: (e: { loaded?: number; total?: number }) => {
                        try {
                            if (e.total) this.assertFallbackAudioSize(e.total);
                            if (e.loaded) this.assertFallbackAudioSize(e.loaded);
                        } catch (error) {
                            limitError = error as AudioFallbackLimitError;
                            abortController.abort();
                            inactivityReject(limitError);
                            return;
                        }
                        resetTimer();
                        reportProgress(e.loaded || 0, e.total || null);
                    },
                }).finally(() => {
                    clearTimeout(activityTimer);
                    signal?.removeEventListener('abort', onExternalAbort);
                });
                try {
                    const response = await Promise.race([download, inactivityGuard]);
                    this.assertFallbackAudioSize(response.data.byteLength);
                    return response.data;
                } catch (error) {
                    if (limitError) throw limitError;
                    throw error;
                }
            };

            const tryGmRequestDownload = async (): Promise<ArrayBuffer> => {
                const abortController = new AbortController();
                const onExternalAbort = () => abortController.abort();
                signal?.addEventListener('abort', onExternalAbort);
                let limitError: AudioFallbackLimitError | null = null;
                try {
                    const res = await gmRequest({
                        url: originalUrl,
                        responseType: 'arraybuffer',
                        timeout: 120_000,
                        signal: abortController.signal,
                        onprogress: (event) => {
                            try {
                                if (event.lengthComputable && event.total > 0) {
                                    this.assertFallbackAudioSize(event.total);
                                }
                                if (event.loaded > 0) this.assertFallbackAudioSize(event.loaded);
                            } catch (error) {
                                limitError = error as AudioFallbackLimitError;
                                abortController.abort();
                                return;
                            }
                            reportProgress(event.loaded, event.lengthComputable ? event.total : null);
                        },
                    });
                    const response = res.response as ArrayBuffer;
                    this.assertFallbackAudioSize(response.byteLength);
                    return response;
                } catch (error) {
                    if (limitError) throw limitError;
                    throw error;
                } finally {
                    signal?.removeEventListener('abort', onExternalAbort);
                }
            };

            try {
                if (preferGmRequest) {
                    arrayBuffer = await tryGmRequestDownload();
                    Logger.debug('[Whisper] Audio downloaded via gmRequest:', (arrayBuffer.byteLength / 1024 / 1024).toFixed(2) + 'MB');
                } else {
                    arrayBuffer = await tryAxiosDownload();
                    Logger.debug('[Whisper] Audio downloaded via axios:', (arrayBuffer.byteLength / 1024 / 1024).toFixed(2) + 'MB');
                }
            } catch (primaryErr) {
                // If aborted due to track change, propagate immediately — don't try fallbacks
                if (signal?.aborted) throw new DOMException('Download aborted (track changed)', 'AbortError');
                if (primaryErr instanceof AudioFallbackLimitError) throw primaryErr;
                Logger.warn(
                    `[Whisper] ${preferGmRequest ? 'gmRequest' : 'axios'} download failed, trying ${preferGmRequest ? 'axios' : 'gmRequest'}:`,
                    primaryErr,
                );
                try {
                    if (preferGmRequest) {
                        arrayBuffer = await tryAxiosDownload();
                        Logger.debug('[Whisper] Audio downloaded via axios:', (arrayBuffer.byteLength / 1024 / 1024).toFixed(2) + 'MB');
                    } else {
                        arrayBuffer = await tryGmRequestDownload();
                        Logger.debug('[Whisper] Audio downloaded via gmRequest:', (arrayBuffer.byteLength / 1024 / 1024).toFixed(2) + 'MB');
                    }
                } catch (secondaryErr) {
                    if (signal?.aborted) throw new DOMException('Download aborted (track changed)', 'AbortError');
                    if (secondaryErr instanceof AudioFallbackLimitError) throw secondaryErr;
                    Logger.warn('[Whisper] Secondary download transport failed, trying fetch');
                    const res = await fetch(originalUrl, { signal });
                    arrayBuffer = await this.readResponseArrayBufferBounded(res, signal);
                    Logger.debug('[Whisper] Audio downloaded via fetch:', (arrayBuffer.byteLength / 1024 / 1024).toFixed(2) + 'MB');
                }
            }

            // Store in AudioCache for future use
            try {
                await audioCache?.cacheAudio(originalUrl, new Blob([arrayBuffer]));
            } catch {
                // Non-critical
            }
        }

        if (!arrayBuffer) throw new Error(I18n.t('whisperFetchAudioFailed'));
        this.assertFallbackAudioSize(arrayBuffer.byteLength);

        // Check abort signal before starting decode — OfflineAudioContext is not cancellable
        if (signal?.aborted) {
            throw new DOMException('Decode aborted (track changed)', 'AbortError');
        }

        this.dispatchProgress(I18n.t('whisperDecodingAudio'), 55, 'loading');
        return this.decodeToPcm(arrayBuffer, signal);
    }

    private getAudioDecodeTimeoutMs(byteLength: number): number {
        const sizeMiB = Math.max(1, byteLength / (1024 * 1024));
        return Math.min(
            AUDIO_DECODE_TIMEOUT_MAX_MS,
            Math.max(AUDIO_DECODE_TIMEOUT_MIN_MS, Math.round(sizeMiB * AUDIO_DECODE_TIMEOUT_PER_MIB_MS)),
        );
    }

    private waitForAudioOperation<T>(operation: Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                clearTimeout(timer);
                signal?.removeEventListener('abort', onAbort);
            };
            const finish = (callback: () => void) => {
                if (settled) return;
                settled = true;
                cleanup();
                callback();
            };
            const onAbort = () => finish(() => reject(new DOMException('Decode aborted (track changed)', 'AbortError')));
            const timer = window.setTimeout(() => {
                finish(() => reject(new Error(I18n.format('whisperDecodeTimeout', {
                    seconds: Math.round(timeoutMs / 1000),
                }))));
            }, timeoutMs);

            if (signal?.aborted) {
                onAbort();
                return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            operation.then(
                (value) => finish(() => resolve(value)),
                (error) => finish(() => reject(error)),
            );
        });
    }

    private async decodeToPcm(arrayBuffer: ArrayBuffer, signal?: AbortSignal): Promise<Float32Array> {
        const timeoutMs = this.getAudioDecodeTimeoutMs(arrayBuffer.byteLength);
        // Offline contexts do not consume Chrome's small live-AudioContext
        // quota, so rapid track changes cannot exhaust the six-context cap.
        const decoderContext = new OfflineAudioContext(1, 1, TARGET_SAMPLE_RATE);
        const audioBuffer = await this.waitForAudioOperation(
            decoderContext.decodeAudioData(arrayBuffer),
            timeoutMs,
            signal,
        );

        // Resample to 16kHz natively (band-limited by the browser), but keep the
        // channels separate: connecting a stereo buffer to a mono destination
        // invokes the spec down-mix 0.5*(L+R), which comb-filters or cancels
        // anti-phase binaural content — exactly the quiet whisper that matters.
        // The correlation-aware downmixer is applied afterwards so the decoded
        // path and the live capture path agree.
        const totalSamples = Math.ceil(audioBuffer.duration * TARGET_SAMPLE_RATE);
        if (!Number.isFinite(totalSamples) || totalSamples <= 0) {
            throw new Error(I18n.t('whisperDecodeInvalidAudio'));
        }
        const renderChannels = Math.min(2, Math.max(1, audioBuffer.numberOfChannels));
        // decodeAudioData normally returns PCM at the decoding context's rate.
        // Avoid allocating and rendering another full track in that case.
        if (audioBuffer.sampleRate === TARGET_SAMPLE_RATE && audioBuffer.numberOfChannels <= 2) {
            const left = audioBuffer.getChannelData(0);
            return audioBuffer.numberOfChannels === 1
                ? left
                : downmixSpeechPreserving([left, audioBuffer.getChannelData(1)]);
        }
        const offlineCtx = new OfflineAudioContext(renderChannels, totalSamples, TARGET_SAMPLE_RATE);
        const source = offlineCtx.createBufferSource();
        source.buffer = audioBuffer;
        source.connect(offlineCtx.destination);
        source.start(0);
        const rendered = await this.waitForAudioOperation(offlineCtx.startRendering(), timeoutMs, signal);

        if (rendered.numberOfChannels < 2) return rendered.getChannelData(0);
        const channels: Float32Array[] = [];
        for (let i = 0; i < rendered.numberOfChannels; i++) channels.push(rendered.getChannelData(i));
        return downmixSpeechPreserving(channels);
    }

    // ------------------------------------------------------------------------
    // Lookahead processing loop
    // ------------------------------------------------------------------------

    private startProcessingLoop(): void {
        this.stopProcessingLoop();
        const settings = this.getExecutionSettings();
        // Synchronously attempt the first chunk before relying on the poll
        // interval. If the model reported ready before the compatibility decode
        // supplied pcmBuffer, the ready handler's kick was a no-op; kicking here
        // (once pcmBuffer exists) avoids waiting a full poll cycle — or a seek —
        // to wake transcription. maybeProcessNextChunk() is itself guarded on
        // transcribing/pcmBuffer/modelReady, so an early call is a safe no-op.
        this.maybeProcessNextChunk();
        if (this.modelReady) this.updateTranscribingProgress();
        this.processingLoopId = window.setInterval(() => {
            this.maybeProcessNextChunk();
            if (this.modelReady) this.updateTranscribingProgress();
        }, settings.pollIntervalMs);
    }

    private stopProcessingLoop(): void {
        if (this.processingLoopId !== null) {
            clearInterval(this.processingLoopId);
            this.processingLoopId = null;
        }
    }

    private maybeProcessNextChunk(): void {
        if (!this.transcribing || !this.pcmBuffer) return;
        if (!this.modelReady) return;
        if (this.seekInProgress) return;

        // Skip only ranges proven to have completed inference. Transcript text
        // is sparse by nature (silence and filtered hallucinations create no
        // segment), so first/last subtitle bounds cannot represent coverage.
        const nextMissingCursor = getWhisperContiguousEnd(
            this.processedRanges,
            this.transcribedUpTo,
        );
        if (nextMissingCursor > this.transcribedUpTo + 0.01) {
            Logger.debug('[Whisper] Advancing cursor past analyzed coverage', {
                was: this.transcribedUpTo.toFixed(2),
                advancedTo: nextMissingCursor.toFixed(2),
            });
            this.transcribedUpTo = nextMissingCursor;
        }

        // Sentinel: detect track changes that EventBus missed
        // Resolve blob URLs so comparison isn't fooled by AudioCache URL mutation
        const bridgeTrack = this.bridge.currentTrack;
        const rawBridgeSrc = bridgeTrack?.hash || this.resolveTrackUrl(bridgeTrack);
        const bridgeSrc = rawBridgeSrc ? this.resolveOriginalUrl(rawBridgeSrc) : null;
        if (bridgeSrc && this.currentTrackSrc && bridgeSrc !== this.currentTrackSrc) {
            Logger.warn('[Whisper] Stale track in processing loop, triggering reset', {
                expected: this.currentTrackSrc,
                actual: bridgeSrc,
            });
            this.handleTrackChange(bridgeSrc);
            return;
        }

        // Verify pcmBuffer belongs to the current track (sanity check against stale audio)
        if (this.pcmSourceUrl) {
            const expectedUrl = this.resolveTrackUrl();
            if (expectedUrl && expectedUrl !== this.pcmSourceUrl) {
                Logger.error('[Whisper] PCM buffer mismatch! Buffer from wrong track.', {
                    pcmSource: this.pcmSourceUrl,
                    expectedSource: expectedUrl,
                    currentTrackSrc: this.currentTrackSrc,
                });
                this.handleTrackChange(bridgeSrc || this.currentTrackSrc || '');
                return;
            }
        }

        const audio = this.audio || getAudioElement();
        if (!audio) return;

        const settings = this.getExecutionSettings();
        this.checkForStalledChunks(settings);
        if (this.workerQueueSaturated) return;
        // The worker owns exactly one active inference plus one waiting window.
        // Admitting a third controller chunk would replace that waiting window
        // and can starve the oldest missing range forever under slow inference.
        const maxPending = this.hasWorkerChunkActivity
            ? Math.min(settings.maxPendingChunks, 2)
            : 1;
        if (this.pendingChunks >= maxPending) return;
        const playhead = audio.currentTime;
        const runtimeCoverage = summarizeWhisperCoverage({
            origin: this.runtimeProgressOrigin,
            processed: this.processedRanges,
            unavailable: this.unavailableRanges,
        }, playhead, Math.max(this.pcmDuration, playhead));
        this.lastBacklogSeconds = runtimeCoverage.backlogSeconds;
        const schedulingWindow = selectWhisperSchedulingWindow({
            adaptive: settings.adaptiveCatchUp === true,
            foregroundChunkSeconds: settings.chunkLengthS,
            foregroundOverlapSeconds: settings.strideLengthS,
            catchUpChunkSeconds: settings.catchUpChunkLengthS,
            catchUpOverlapSeconds: settings.catchUpStrideLengthS,
            backlogSeconds: runtimeCoverage.backlogSeconds,
            throughputRatio: this.throughputRatio,
        });
        // The first window after a start or a scrub is deliberately short and
        // non-overlapping: a full-length window costs the same encoder pass but
        // makes the user wait its entire duration before any text appears, which
        // reads as "stuck after decoding". Subsequent windows use the full
        // context, which is what actually drives accuracy.
        // Only worth doing when it actually shortens the wait; if the configured
        // window is already short, the normal path is already responsive and
        // keeping its overlap is better for accuracy.
        const useBootstrapWindow = this.bootstrapWindowPending
            && this.liveCaptureActive
            && !this.liveCaptureEnded
            && schedulingWindow.chunkLengthSeconds > BOOTSTRAP_CHUNK_LENGTH_S;
        const chunkLengthS = useBootstrapWindow
            ? Math.min(schedulingWindow.chunkLengthSeconds, BOOTSTRAP_CHUNK_LENGTH_S)
            : schedulingWindow.chunkLengthSeconds;
        const overlapSec = useBootstrapWindow
            ? 0
            : Math.min(
                schedulingWindow.overlapSeconds,
                Math.max(1, chunkLengthS - 1),
            );
        const chunkSamples = Math.floor(chunkLengthS * TARGET_SAMPLE_RATE);

        this.transcribedUpTo = this.clampResumeToAvailablePcm(this.transcribedUpTo).resumeFrom;

        // Live transcription is only useful if it tracks what is being heard.
        // The cursor otherwise only ever advances one window at a time, so lag
        // acquired while the model loaded — or during one slow stretch — is
        // permanent for the rest of the track, and the user sees subtitles for
        // audio that played a minute ago. (Scrubbing was the only reset, which
        // is exactly the workaround users reported.)
        //
        // Once the backlog is beyond recovery, jump to the playhead and record
        // the skipped span as unavailable rather than pretending it was covered,
        // so coverage reporting stays honest and the gap can be backfilled.
        if (this.liveCaptureActive && !this.liveCaptureEnded) {
            const resyncThreshold = Math.max(LIVE_RESYNC_MIN_BACKLOG_SEC, chunkLengthS * 2);
            if (playhead - this.transcribedUpTo > resyncThreshold) {
                const resyncTarget = Math.max(this.transcribedUpTo, playhead - overlapSec);
                if (resyncTarget > this.transcribedUpTo) {
                    this.unavailableRanges = addWhisperCoverage(
                        this.unavailableRanges,
                        this.transcribedUpTo,
                        resyncTarget,
                    );
                    Logger.debug('[Whisper] Re-anchoring to the playhead after falling behind', {
                        from: this.transcribedUpTo,
                        to: resyncTarget,
                        backlogSeconds: runtimeCoverage.backlogSeconds,
                    });
                    this.transcribedUpTo = resyncTarget;
                }
            }
        }

        // Don't process past currently available audio. A live buffer is not
        // complete until the media element actually ends.
        if (this.transcribedUpTo >= this.pcmDuration) {
            if ((!this.liveCaptureActive || this.liveCaptureEnded) && this.pendingChunks === 0) {
                this.finalizeOnIdle = true;
                this.maybeFinalizeTranscript();
            }
            return;
        }

        // Extract chunk from PCM buffer
        const availableSamples = this.liveCaptureActive ? this.pcmSampleLength : this.pcmBuffer.length;
        const relativeStartTime = Math.max(0, this.transcribedUpTo - this.pcmBufferStartTime);
        const startSample = Math.floor(relativeStartTime * TARGET_SAMPLE_RATE);
        const endSample = Math.min(startSample + chunkSamples, availableSamples);
        if (endSample <= startSample) return;
        let chunk = this.pcmBuffer.subarray(startSample, endSample);

        // Wait for a complete live chunk. At end-of-track the final partial
        // chunk is padded below so short tracks are still transcribed.
        if (this.liveCaptureActive && !this.liveCaptureEnded && chunk.length < chunkSamples) return;

        // Pad final chunk if needed
        if (chunk.length < chunkSamples) {
            const padded = new Float32Array(chunkSamples);
            padded.set(chunk);
            chunk = padded;
        }

        // Chunks near the playhead get high priority for responsive scrubbing
        const distFromPlayhead = Math.abs(this.transcribedUpTo - playhead);
        const priority = distFromPlayhead <= 30 ? 0 : 1;
        this.sendChunk(chunk, this.transcribedUpTo, settings, priority, chunkLengthS, overlapSec, distFromPlayhead);
        this.transcribedUpTo += chunkLengthS - overlapSec;
        this.bootstrapWindowPending = false;
    }

    private getChunkStallTimeoutMs(settings: WhisperSettings, chunkId?: number): number {
        const chunkLengthSeconds = typeof chunkId === 'number'
            ? this.chunkWindowLengths.get(chunkId) ?? settings.chunkLengthS
            : settings.chunkLengthS;
        return getWhisperStallWatchdogMs(
            settings.backend,
            chunkLengthSeconds,
            settings.backend === 'webgpu' && !this.workerHasCompletedInference,
            settings.model,
            this.inferenceDurationEwmaMs || 0,
        );
    }

    private checkForStalledChunks(settings: WhisperSettings): void {
        if (!this.transcribing || this.pendingChunks <= 0 || this.chunkStartedAt.size === 0) return;
        const now = performance.now();
        let stalledChunkId: number | null = null;
        let stalledForMs = 0;
        let greatestOverdueMs = 0;

        for (const [chunkId, startedAt] of this.chunkStartedAt.entries()) {
            const lastActivity = this.chunkLastActivity.get(chunkId) ?? startedAt;
            const ageMs = now - lastActivity;
            const overdueMs = ageMs - this.getChunkStallTimeoutMs(settings, chunkId);
            if (overdueMs > greatestOverdueMs) {
                greatestOverdueMs = overdueMs;
                stalledForMs = ageMs;
                stalledChunkId = chunkId;
            }
        }

        if (stalledChunkId === null) return;
        this.recoverFromStalledChunks(settings, stalledChunkId, stalledForMs);
    }

    private recoverFromStalledChunks(settings: WhisperSettings, stalledChunkId: number, stalledForMs: number): void {
        const now = performance.now();
        if (now - this.lastChunkStallRecoveryAt < Whisper.CHUNK_STALL_RECOVERY_COOLDOWN_MS) return;
        this.lastChunkStallRecoveryAt = now;
        this.chunkStallRecoveryCount += 1;

        const queuedOffsets = Array.from(this.chunkOffsets.values());
        const earliestOffset = queuedOffsets.length > 0
            ? Math.min(...queuedOffsets)
            : Math.max(0, this.transcribedUpTo - SEEK_BACKFILL_SEC);
        const resumeFrom = Math.max(0, earliestOffset - SEEK_BACKFILL_SEC);

        Logger.warn('[Whisper] Chunk processing stalled; resetting worker', {
            stalledChunkId,
            stalledForMs: Math.round(stalledForMs),
            pendingChunks: this.pendingChunks,
            recoveries: this.chunkStallRecoveryCount,
            resumeFrom,
        });
        this.dispatchProgress(
            I18n.t('whisperRecovering'),
            0,
            'transcribing',
            { stage: 'recovering' },
        );

        if (this.chunkStallRecoveryCount > Whisper.MAX_CHUNK_STALL_RECOVERIES) {
            const message = I18n.t('whisperProcessingStalled');
            this.resetWorker('chunk-stall-terminal', true);
            this.stopTranscription('chunk-stall-terminal');
            AppStore.setWhisperState({
                isTranscribing: false,
                isLoadingModel: false,
                progress: 0,
                progressMessage: message,
                stage: 'error',
            });
            this.showStatus(`<span class="whisper-error-indicator">${this.escapeHtml(message)}</span>`);
            return;
        }

        this.resetWorker('chunk-stall-timeout', true);
        this.clearChunkTracking({ resetRecovery: false, resetChunkCounter: false });
        // Retry the earliest stalled range. Existing processed coverage remains
        // authoritative, so maybeProcessNextChunk() will skip only audio that
        // actually completed inference instead of jumping over a sparse gap
        // because a later subtitle happened to exist.
        this.transcribedUpTo = this.clampResumeToAvailablePcm(resumeFrom).resumeFrom;
        this.modelReady = false;
        this.initWorker(settings);
    }

    private recoverFromPoisonedWorker(message: WorkerPoisonedMessage): void {
        const reason = message.data?.reason || 'worker-poisoned';
        if (!this.worker) return;
        if (!this.transcribing) {
            this.resetWorker(reason, true);
            return;
        }

        this.consecutiveInferenceTimeouts += 1;
        const maximumRecoveries = this.activeRunSettings?.backend === 'webgpu'
            && (reason === 'inference-runtime-error' || reason === 'webgpu-adapter-unavailable')
            ? Whisper.MAX_CONSECUTIVE_WEBGPU_RUNTIME_RECOVERIES
            : Whisper.MAX_CONSECUTIVE_INFERENCE_TIMEOUTS;
        const recovery = buildPoisonedWorkerRecoveryPlan({
            reason,
            queuedOffsets: Array.from(this.chunkOffsets.values()),
            transcribedUpTo: this.transcribedUpTo,
            pcmBufferStartTime: this.pcmBufferStartTime,
            consecutiveTimeouts: this.consecutiveInferenceTimeouts,
            maximumTimeouts: maximumRecoveries,
        });
        Logger.warn('[Whisper] Replacing poisoned inference worker without stopping the live run', {
            reason,
            chunkId: message.data?.chunkId ?? message.chunkId,
            elapsedMs: message.data?.elapsedMs,
            budgetMs: message.data?.budgetMs,
            kind: message.data?.kind,
            backend: message.data?.backend,
            model: message.data?.model,
            chunkLengthS: message.data?.chunkLengthS,
            observedInferenceMs: message.data?.observedInferenceMs,
            pendingChunks: this.pendingChunks,
            resumeFrom: recovery.resumeFrom,
            consecutiveTimeouts: this.consecutiveInferenceTimeouts,
        });
        // A poisoned ORT/WebGPU session must be gone before any replacement can
        // acquire a device or allocate a second copy of the model.
        this.resetWorker(recovery.terminal ? recovery.terminalReason : reason, true);

        if (recovery.terminal) {
            this.stopAfterPoisonedWorker(message, recovery.terminalReason);
            return;
        }

        this.resumeAfterPoisonedWorker(recovery);
    }

    private stopAfterPoisonedWorker(
        message: WorkerPoisonedMessage,
        terminalReason: string,
    ): void {
        const stalledMessage = message.data?.gpuFailure
            ? I18n.t('whisperGpuCrashed')
            : I18n.t('whisperProcessingStalled');
        this.stopTranscription(terminalReason);
        AppStore.setWhisperState({
            isTranscribing: false,
            isLoadingModel: false,
            progress: 0,
            progressMessage: stalledMessage,
            stage: 'error',
        });
        this.showStatus(`<span class="whisper-error-indicator">${this.escapeHtml(stalledMessage)}</span>`);
    }

    private resumeAfterPoisonedWorker(recovery: PoisonedWorkerRecoveryPlan): void {
        // A forced checkpoint makes refresh recovery include every finalized
        // segment even when the regular trailing throttle has not elapsed.
        this.flushCacheCheckpoint(false);
        this.transcribedUpTo = recovery.resumeFrom;
        this.modelReady = false;
        // Preserve the explicit dropped-audio notice when the requested retry
        // range has already aged out of the bounded capture buffer.
        if (recovery.droppedSeconds > 0) {
            this.unavailableRanges = addWhisperCoverage(
                this.unavailableRanges,
                recovery.requestedResume,
                this.pcmBufferStartTime,
            );
            this.droppedBufferSeconds += recovery.droppedSeconds;
            this.reportLiveLag('capture-buffer-trim', recovery.droppedSeconds);
            AppStore.setWhisperState({ stage: 'recovering' });
        } else {
            this.dispatchProgress(
                I18n.t('whisperRecovering'),
                0,
                'transcribing',
                { stage: 'recovering' },
            );
        }
        this.initWorker(this.getExecutionSettings());
    }

    private recoverFromFailedWorkerLoad(message: WorkerLoadFailedMessage): void {
        if (this.shouldIgnoreWorkerLoadFailure(message)) return;

        const backend = firstNonBlankString(message.backend, message.data?.backend, this.loadedPlan?.backend);
        const errorMessage = firstNonBlankString(
            message.data?.message,
            'Whisper model session creation failed',
        );
        const attemptedModel = firstNonBlankString(
            message.model,
            message.data?.model,
            this.loadedPlan?.model,
            this.getExecutionSettings().model,
        );
        const attemptedDtype = firstNonBlankString(message.dtype, message.data?.dtype);

        Logger.error('[Whisper] Worker model load failed', {
            backend: displayDiagnosticValue(backend),
            model: attemptedModel,
            dtype: displayDiagnosticValue(attemptedDtype),
            sessionPoisoned: message.data?.sessionPoisoned === true,
            message: errorMessage,
        });

        const selected = this.resolveFailedLoadedPlan(attemptedModel, backend);
        const transientReplacementAdapterFailure = this.transcribing
            && selected.backend === 'webgpu'
            && this.consecutiveInferenceTimeouts > 0
            && /Requested WebGPU backend is unavailable|navigator\.gpu|requestAdapter|no usable (?:hardware )?adapter/i.test(errorMessage);
        if (transientReplacementAdapterFailure) {
            Logger.warn('[Whisper] Replacement WebGPU adapter is not ready; retrying the exact plan');
            this.recoverFromPoisonedWorker({
                status: 'worker-poisoned',
                data: {
                    reason: 'webgpu-adapter-unavailable',
                    message: errorMessage,
                    gpuFailure: true,
                },
            });
            return;
        }
        const userMessage = I18n.format('whisperPinnedLoadFailed', {
            model: displayModelName(selected.model),
            backend: selected.backend.toUpperCase(),
        });
        this.failPinnedSelection(userMessage, `${selected.backend}-model-load-failed`);
    }

    private shouldIgnoreWorkerLoadFailure(message: WorkerLoadFailedMessage): boolean {
        if (!this.worker) return true;
        return typeof message.chunkId === 'number' && !this.isCurrentChunkMessage(message.chunkId);
    }

    private resolveFailedLoadedPlan(model: string, backend: string): Readonly<WhisperLoadedPlan> {
        if (this.loadedPlan) return this.loadedPlan;
        return {
            model,
            backend: backend === 'wasm' ? 'wasm' : 'webgpu',
            multilingual: this.getExecutionSettings().multilingual,
        };
    }

    private seekDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    private seekingRafId = 0;

    private handleSeek = (): void => {
        if (!this.audio) return;

        if (!this.seekInProgress) {
            this.seekInProgress = true;
            if (this.worker && this.pendingChunks > 0) {
                // `flush-queue` cannot cancel the active Transformers/ORT call.
                // Detach and terminate its owner now so the final destination
                // never waits for obsolete inference (or its hard timeout).
                this.restartWorkerAfterSeek = true;
                this.resetWorker('seek-active-inference', true);
            } else {
                // No active work exists, so preserving the loaded model is safe.
                // Still clear any controller-owned queue state before the worker
                // can promote an obsolete waiting window.
                this.clearChunkTracking({ resetRecovery: true, resetChunkCounter: false });
                if (this.worker) this.worker.postMessage({ type: 'flush-queue' });
            }
        }

        // Cancel any pending RAF to avoid stale updates
        if (this.seekingRafId) {
            cancelAnimationFrame(this.seekingRafId);
            this.seekingRafId = 0;
        }

        // Defer snapshot to next frame so audio.currentTime has synchronized with seek target.
        // During rapid scrubbing, the seeking event fires before currentTime updates, causing
        // subtitles to lag behind the scrubber position.
        this.seekingRafId = requestAnimationFrame(() => {
            this.seekingRafId = 0;
            this.emitWhisperSnapshot('seek');
        });

        if (this.seekDebounceTimer) {
            clearTimeout(this.seekDebounceTimer);
        }

        // Debounce re-anchoring and new chunk submission until scrub settles.
        this.seekDebounceTimer = setTimeout(() => {
            this.settleSeek(true);
        }, 100);
    };

    private settleSeek(scheduleNextChunk: boolean): void {
        if (!this.seekInProgress || !this.audio) return;

        if (this.seekDebounceTimer) clearTimeout(this.seekDebounceTimer);
        this.seekDebounceTimer = null;
        const seekTime = this.audio.currentTime;
        Logger.debug('[Whisper] Seek settled:', seekTime.toFixed(2));

        if (this.liveCaptureActive) {
            // Captured PCM cannot bridge a discontinuous media timeline. Start
            // a fresh bounded window at the final destination; intermediate
            // scrub positions were never admitted to the scheduler.
            this.resetLivePcmBuffer(seekTime);
        } else {
            // A decoded source can immediately backfill context before the
            // final destination. Coverage, not the old scheduling cursor,
            // decides where inference resumes because sent-but-unfinished
            // chunks were invalidated at scrub start.
            const newTarget = Math.max(0, seekTime - SEEK_BACKFILL_SEC);
            const coveredThrough = getWhisperContiguousEnd(
                this.processedRanges,
                newTarget,
            );
            const destinationCovered = coveredThrough >= seekTime - 0.01;
            if (!destinationCovered) {
                this.transcribedUpTo = newTarget;
                this.runtimeProgressOrigin = newTarget;
                Logger.debug('[Whisper] Seek to untranscribed gap, re-anchoring cursor', {
                    seekTime: seekTime.toFixed(2),
                    newTarget: newTarget.toFixed(2),
                    nextCoveredThrough: coveredThrough.toFixed(2),
                });
            } else {
                this.runtimeProgressOrigin = seekTime;
                // The destination itself needs no work, but scrub-start queue
                // eviction may have invalidated unfinished look-ahead windows.
                // Resume at the first whole-track coverage gap instead of the
                // old sent cursor, which was not proof of completed inference.
                this.transcribedUpTo = getWhisperContiguousEnd(
                    this.processedRanges,
                    0,
                );
            }
        }

        const shouldRestartWorker = this.restartWorkerAfterSeek;
        this.restartWorkerAfterSeek = false;
        this.seekInProgress = false;
        this.emitWhisperSnapshot('seek');
        if (!scheduleNextChunk) return;
        if (shouldRestartWorker && this.transcribing) {
            this.initWorker(this.getExecutionSettings());
            return;
        }
        this.maybeProcessNextChunk();
    }

    private handlePause = (): void => {
        this.maybeProcessNextChunk();
    };

    private handlePlay = (): void => {
        // Refresh subtitle state after resume and continue processing loop naturally.
        if (this.liveCaptureActive) this.liveCaptureEnded = false;
        this.emitWhisperSnapshot('seek');
    };

    private handleEnded = (): void => {
        if (!this.transcribing) return;
        Logger.debug('[Whisper] Audio ended');
        if (this.liveCaptureActive) this.liveCaptureEnded = true;
        this.maybeProcessNextChunk();
    };

    private emitWhisperSnapshot(source: 'seek' | 'update' | 'complete' | 'cache' = 'seek'): void {
        if (!this.transcribing || this.segments.length === 0) return;
        const audio = this.audio || getAudioElement();
        const now = audio?.currentTime ?? 0;
        const active = this.findSegmentAt(now);
        EventBus.emit('whisper:update', {
            text: active?.text || '',
            segments: [...this.segments],
            final: false,
            sourceLanguageHint: getWhisperSourceLanguageHint(this.getExecutionSettings().language),
            outputLanguageHint: getWhisperOutputLanguageHint(this.getExecutionSettings()),
            live: true,
            source,
            timingQuality: this.timingQuality || 'segment',
        });
    }

    private findSegmentAt(timeSec: number): WhisperSegment | null {
        // Exact cue bounds are authoritative. Holding an arbitrarily old line
        // through an uncovered gap makes random scrubbing appear to succeed
        // while presenting speech from the previous playhead.
        for (let i = this.segments.length - 1; i >= 0; i--) {
            const seg = this.segments[i];
            if (seg.start <= timeSec) {
                if (!seg.end || timeSec <= seg.end + 0.05) return seg;
                break;
            }
        }
        return null;
    }

    // ------------------------------------------------------------------------
    // Worker handling
    // ------------------------------------------------------------------------

    private ensureWorker(): void {
        if (this.worker) return;
        const worker = createWhisperWorker();
        this.worker = worker;
        worker.onmessage = (e: MessageEvent<WorkerMessage>) => {
            if (this.worker !== worker) return;
            this.handleWorkerMessage(e);
        };
        worker.onerror = (e: ErrorEvent) => {
            if (this.worker !== worker) return;
            const errObj = (e as ErrorEvent & { error?: unknown }).error;
            const errorMsg = e.message || (errObj instanceof Error ? errObj.message : '') || 'Unknown worker error';
            const isGpuError = this.isGpuErrorMessage(errorMsg);
            const details = {
                message: errorMsg,
                filename: e.filename,
                lineno: e.lineno,
                colno: e.colno,
                error: errObj ? String(errObj) : undefined,
            };
            Logger.error('[Whisper] Worker error:', details);
            this.gpuCrashed = isGpuError;
            const userMessage = isGpuError
                ? I18n.t('whisperGpuCrashed')
                : I18n.format('whisperWorkerError', { message: errorMsg });
            this.failPinnedSelection(userMessage, 'worker-error');
        };
        Logger.debug('[Whisper] Worker created');
    }

    private settleWorkerInitSentinel(): void {
        if (!this.workerInitPending) return;
        // CrashGuard's negative sentinel is only meant to survive a hard page/
        // process crash. Any reset reached in this process is a handled outcome
        // and must not accumulate toward a future false auto-disable.
        MLCrashGuard.initComplete('whisper');
        this.workerInitPending = null;
    }

    private resetWorker(reason: string, terminateImmediately = false): void {
        this.releaseLoadLease();
        this.clearModelLoadTimer();
        this.clearWorkerRestartTimer();
        this.workerInitGeneration++;
        this.settleWorkerInitSentinel();
        if (this.worker) {
            const dyingWorker = this.worker;
            const previousBackend = this.loadedPlan?.backend
                ?? this.activeRunSettings?.backend
                ?? null;
            // Invalidate and detach synchronously. The reset message is allowed
            // a short cleanup window, but late ready/error events from this
            // worker must not affect a replacement worker or a re-enabled run.
            this.worker = null;
            dyingWorker.onmessage = null;
            dyingWorker.onerror = null;
            // Disposing a WebGPU pipeline is asynchronous and can race the
            // replacement worker's session compilation. Terminate its owner
            // immediately; healthy WASM workers may still use graceful reset.
            if (terminateImmediately || previousBackend === 'webgpu') {
                // Session-creation failures can leave unreachable partial ONNX
                // sessions and a rejected module-level initialization chain.
                // There is no usable pipeline to dispose in that case.
                try { dyingWorker.terminate(); } catch { /* ignore */ }
                if (previousBackend === 'webgpu'
                    && /firefox/i.test(navigator.userAgent || '')) {
                    const recoveryMultiplier = this.consecutiveInferenceTimeouts > 0
                        ? 2 ** this.consecutiveInferenceTimeouts
                        : 1;
                    const reclamationDelayMs = Math.min(
                        FIREFOX_WEBGPU_RECOVERY_COOLDOWN_MAX_MS,
                        FIREFOX_WEBGPU_RESTART_COOLDOWN_MS * recoveryMultiplier,
                    );
                    this.webGpuRestartNotBefore = Math.max(
                        this.webGpuRestartNotBefore,
                        performance.now() + reclamationDelayMs,
                    );
                }
            } else {
                // Healthy pipelines get a short cleanup window before termination.
                try { dyingWorker.postMessage({ type: 'reset' }); } catch { /* ignore */ }
                setTimeout(() => { try { dyingWorker.terminate(); } catch { /* ignore */ } }, 500);
            }
        }
        if (this.errorDismissTimer) { clearTimeout(this.errorDismissTimer); this.errorDismissTimer = null; }
        this.modelLoadingProgress.clear();
        this.modelReady = false;
        this.workerHasCompletedInference = false;
        this.loadedPlan = null;
        this.loadedWorkerConfigKey = '';
        this.manualModelPreparation = false;
        this.clearChunkTracking({ resetRecovery: false, resetChunkCounter: false });
        Logger.warn('[Whisper] Worker reset:', reason);
    }

    private initWorker(settings: WhisperSettings): void {
        const requestedPlan = createLoadedPlan(settings);
        const requestedConfigKey = createWorkerConfigKey(settings);
        const restartDelayMs = settings.backend === 'webgpu'
            ? this.webGpuRestartNotBefore - performance.now()
            : 0;
        if (restartDelayMs > 0) {
            // Keep only the latest requested settings while the prior Firefox
            // WebGPU owner is being reclaimed. No model/backend substitution.
            this.deferredWorkerSettings = settings;
            if (this.workerRestartTimer === null) {
                this.workerRestartTimer = window.setTimeout(() => {
                    this.workerRestartTimer = null;
                    const deferred = this.deferredWorkerSettings;
                    this.deferredWorkerSettings = null;
                    if (!deferred || !this.enabled) return;
                    const latest = this.transcribing
                        ? this.getExecutionSettings()
                        : this.getWhisperSettings();
                    const nextSettings = createWorkerConfigKey(deferred) === createWorkerConfigKey(latest)
                        ? deferred
                        : latest;
                    this.initWorker(nextSettings);
                }, Math.ceil(restartDelayMs));
            }
            Logger.debug('[Whisper] Waiting for Firefox WebGPU worker resources to be reclaimed', {
                delayMs: Math.ceil(restartDelayMs),
                model: requestedPlan.model,
                backend: requestedPlan.backend,
            });
            return;
        }
        if (canReuseReadyWorker(
            this.worker,
            this.modelReady,
            this.loadedPlan,
            requestedPlan,
            this.loadedWorkerConfigKey,
            requestedConfigKey,
        )) {
            Logger.debug('[Whisper] Reusing ready model for the exact execution plan');
            return;
        }
        if (canReusePendingWorker(
            this.worker,
            this.workerInitPending,
            requestedPlan,
            requestedConfigKey,
        )) {
            Logger.debug('[Whisper] Reusing in-flight initialization for the exact execution plan');
            return;
        }
        const existingWorker = this.worker;
        if (existingWorker) {
            // A worker owns exactly one model/backend/multilingual identity.
            // Never reuse or await it for a different user-selected plan.
            this.inferenceDurationEwmaMs = null;
            this.resetWorker('execution-plan-changed', true);
            // resetWorker may establish Firefox's WebGPU reclamation deadline.
            // Re-enter through the normal gate before creating the exact
            // replacement plan; never compile a second session immediately.
            this.initWorker(settings);
            return;
        }

        this.ensureWorker();
        const worker = this.worker;
        if (!worker) return;

        MLCrashGuard.initStarted('whisper');
        const initGeneration = ++this.workerInitGeneration;
        this.loadedPlan = requestedPlan;
        this.loadedWorkerConfigKey = requestedConfigKey;
        this.workerInitPending = {
            worker,
            generation: initGeneration,
            plan: requestedPlan,
            configKey: requestedConfigKey,
        };
        this.modelReady = false;
        this.dispatchProgress(I18n.t('whisperLoading'), 5, 'model');

        // Acquire a load lease from GpuScheduler to prevent concurrent model loading.
        // Only one worker loads a model at a time (requestAdapter + requestDevice + ONNX compile).
        // The lease is released when the worker reports 'ready' or on error/reset.
        this.releaseLoadLease(); // Release any stale lease from a previous init attempt
        GpuScheduler.acquireLoadLease('whisper').then(release => {
            if (!this.enabled || this.worker !== worker || this.workerInitGeneration !== initGeneration) {
                // Worker was terminated while waiting for lease
                release();
                if (this.workerInitPending?.generation === initGeneration) {
                    this.settleWorkerInitSentinel();
                }
                return;
            }
            this.loadLeaseRelease = release;
            // No timeout - large models can take a while to download
            worker.postMessage({
                type: 'init',
                model: settings.model,
                backend: settings.backend,
                multilingual: settings.multilingual,
                subtask: settings.subtask,
                language: settings.language,
                chunkLengthS: settings.chunkLengthS,
                strideLengthS: settings.strideLengthS,
                preferLowPowerAdapter: settings.preferLowPowerAdapter,
                minWebgpuBufferBytes: settings.minWebgpuBufferBytes,
                gpuVendorHint: DeviceCapabilities.profile.gpuVendor,
                recentInferenceDurationMs: this.inferenceDurationEwmaMs,
                executionDevice: settings.executionDevice,
                encoderDtype: settings.encoderDtype,
                decoderDtype: settings.decoderDtype,
                noRepeatNgramSize: settings.noRepeatNgramSize,
                repetitionPenalty: settings.repetitionPenalty,
            });
            this.armModelLoadTimer(settings, initGeneration);
        }).catch(error => {
            if (this.workerInitPending?.generation === initGeneration) {
                this.settleWorkerInitSentinel();
            }
            Logger.error('[Whisper] Failed to acquire model load lease:', error);
            if (this.worker === worker) {
                this.releaseLoadLease();
                this.dispatchError(I18n.format('whisperWorkerError', {
                    message: error instanceof Error ? error.message : String(error),
                }));
            }
        });
    }

    private releaseLoadLease(): void {
        if (this.loadLeaseRelease) {
            this.loadLeaseRelease();
            this.loadLeaseRelease = null;
        }
    }

    private clearModelLoadTimer(): void {
        if (this.modelLoadTimer) {
            clearTimeout(this.modelLoadTimer);
            this.modelLoadTimer = null;
        }
    }

    private armModelLoadTimer(settings: WhisperSettings, initGeneration = this.workerInitGeneration): void {
        this.clearModelLoadTimer();
        this.modelLoadTimer = window.setTimeout(() => {
            if (this.modelReady || !this.worker || initGeneration !== this.workerInitGeneration) return;
            this.handleModelLoadStall(settings);
        }, MODEL_LOAD_STALL_TIMEOUT_MS);
    }

    private handleModelLoadStall(settings: WhisperSettings): void {
        Logger.warn('[Whisper] Selected model load stalled; keeping execution plan unchanged', {
            model: settings.model,
            backend: settings.backend,
        });
        const message = I18n.t('whisperModelLoadStalled');
        this.failPinnedSelection(message, 'model-load-timeout');
    }

    private sendChunk(
        audio: Float32Array,
        timeOffset: number,
        settings: WhisperSettings,
        priority = 0,
        chunkLengthS = settings.chunkLengthS,
        strideLengthS = settings.strideLengthS,
        playheadDistance = Number.POSITIVE_INFINITY,
    ): void {
        if (!this.worker) return;
        // A subarray aliases the live PCM ring. Transfer a compact owned copy so
        // postMessage cannot detach the ring that subsequent windows reuse.
        const transferableAudio = audio.slice();
        const inputRms = this.computeRms(transferableAudio);
        const chunkId = this.nextChunkId++;
        this.pendingChunks++;
        const sentAt = performance.now();
        this.chunkSendTimes.set(chunkId, sentAt);
        this.chunkLastActivity.set(chunkId, sentAt);
        this.chunkOffsets.set(chunkId, timeOffset);
        this.chunkAdvances.set(chunkId, Math.max(0.01, chunkLengthS - strideLengthS));
        this.chunkWindowLengths.set(chunkId, chunkLengthS);
        this.chunkGenerations.set(chunkId, this.transcriptionGeneration);
        Logger.debug(`[Whisper] Sending chunk ${chunkId}, offset=${timeOffset.toFixed(2)}s, priority=${priority}, samples=${transferableAudio.length}`);
        this.worker!.postMessage({
            type: 'transcribe',
            audio: transferableAudio,
            model: settings.model,
            backend: settings.backend,
            multilingual: settings.multilingual,
            subtask: settings.subtask,
            language: settings.language,
            timeOffset,
            chunkLengthS,
            strideLengthS,
            chunkId,
            priority,
            playheadDistance,
            updateIntervalMs: settings.workerUpdateIntervalMs,
            inputRms,
            executionDevice: settings.executionDevice,
            encoderDtype: settings.encoderDtype,
            decoderDtype: settings.decoderDtype,
            noRepeatNgramSize: settings.noRepeatNgramSize,
            repetitionPenalty: settings.repetitionPenalty,
        }, [transferableAudio.buffer]);
    }

    private handleWorkerMessage(e: MessageEvent<WorkerMessage>): void {
        const message = e.data;

        switch (message.status) {
            case 'initiate':
                if (typeof message.chunkId === 'number' && !this.isCurrentChunkMessage(message.chunkId)) return;
                {
                    const actualBackend: WhisperSettings['backend'] | null = message.backend === 'wasm'
                        ? 'wasm'
                        : message.backend === 'webgpu' ? 'webgpu' : null;
                    const plan = this.loadedPlan;
                    if (!plan || actualBackend !== plan.backend) {
                        const selected = plan ? `${plan.model} / ${plan.backend}` : 'unknown';
                        const actual = `${message.backend || 'unknown'} backend`;
                        this.failPinnedSelection(I18n.format('whisperSelectionMismatch', {
                            selected,
                            actual,
                        }), 'worker-init-selection-mismatch');
                        return;
                    }
                    this.armModelLoadTimer(this.getExecutionSettings());
                    Logger.debug(`[Whisper] Worker backend: ${message.backend}${message.vendor ? ` (${message.vendor})` : ''}`);
                    if (actualBackend === 'wasm') {
                        Logger.debug('[Whisper] Worker using the selected WASM backend');
                        this.dispatchProgress(I18n.t('whisperCpuBackend'), 6, 'model');
                    }
                }
                break;

            case 'ready':
                if (typeof message.chunkId === 'number' && !this.isCurrentChunkMessage(message.chunkId)) return;
                {
                    const plan = this.loadedPlan;
                    const actualBackend = message.backend === 'wasm'
                        ? 'wasm'
                        : message.backend === 'webgpu' ? 'webgpu' : null;
                    const actualModel = String(message.model || '').trim();
                    if (!plan || actualModel !== plan.model || actualBackend !== plan.backend) {
                        const selected = plan ? `${plan.model} / ${plan.backend}` : 'unknown';
                        const actual = `${actualModel || 'unknown model'} / ${actualBackend || 'unknown backend'}`;
                        this.failPinnedSelection(I18n.format('whisperSelectionMismatch', {
                            selected,
                            actual,
                        }), 'worker-ready-selection-mismatch');
                        return;
                    }
                }
                // Capture this before any reset: an explicit Settings download
                // is complete once Transformers has populated browser cache.
                // Keeping the compiled session alive after that point needlessly
                // retains the largest allocation on the page.
                const releasePreparedWorker = this.manualModelPreparation && !this.transcribing;
                this.manualModelPreparation = false;
                // Model ready - clear loading status and hide transcribing indicator
                this.settleWorkerInitSentinel();
                this.releaseLoadLease();
                this.clearModelLoadTimer();
                this.modelReady = true;
                Logger.log('[Whisper] Exact worker plan ready', {
                    ...this.loadedPlan,
                    dtype: String(message.dtype || '').trim() || 'unknown',
                });
                SharedCache.set(
                    CacheKeys.whisperModelReady(this.getEffectiveModelId(), this.getEffectiveBackend()),
                    true,
                    MODEL_READY_TTL_MS,
                );
                EventBus.emit('whisper:progress', { percent: 100, message: I18n.t('downloadWhisperModelReady'), stage: 'ready' });
                if (this.transcribing) {
                    this.dispatchProgress(I18n.t('whisperTranscribing'), 0, 'transcribing');
                } else {
                    this.clearStatus();
                    AppStore.setWhisperState({
                        isTranscribing: false,
                        progress: 100,
                        progressMessage: '',
                        isLoadingModel: false,
                        stage: 'idle',
                        model: displayModelName(this.loadedPlan?.model || ''),
                        backend: this.loadedPlan?.backend || null,
                    });
                }
                if (this.transcribing && this.pcmBuffer) {
                    this.maybeProcessNextChunk();
                }
                if (!this.transcribing) {
                    if (releasePreparedWorker) {
                        this.resetWorker('manual-model-prepared', true);
                    } else {
                        // Automatic warmup is intentionally retained briefly,
                        // but must still honor the device-tier idle budget.
                        this.scheduleIdleUnload();
                    }
                }
                break;

            case 'progress': {
                if (typeof message.chunkId === 'number' && !this.isCurrentChunkMessage(message.chunkId)) return;
                if (this.modelReady) return;
                this.armModelLoadTimer(this.getExecutionSettings());
                const fileName = message.file?.split('/').pop() || message.file || '';
                const progress = this.normalizeModelProgress(message);
                const customMessage = (message as { message?: string }).message;
                const key = customMessage || fileName;
                // Per-file and aggregate events interleave on every network chunk.
                // Keep the watchdog alive above, but repaint only changed percentages.
                if (this.modelLoadingProgress.get(key) !== progress) {
                    this.modelLoadingProgress.set(key, progress);
                    let displayText: string;
                    if (customMessage) {
                        displayText = customMessage;
                    } else if (fileName) {
                        displayText = I18n.format('whisperLoadingModelFile', { file: fileName, progress });
                    } else {
                        displayText = I18n.t('whisperLoading');
                    }
                    // Scale progress: 5-100 maps to 5-80% (leave room for transcription)
                    const scaledProgress = Math.min(80, 5 + progress * 0.75);
                    this.dispatchProgress(displayText, scaledProgress, 'model');
                }
                break;
            }

            case 'queued':
                // Queued work deliberately has no stall timestamp. The worker
                // owns one replaceable waiting window and will emit started when
                // inference actually begins.
                break;

            case 'started': {
                if (!this.transcribing || !this.isCurrentChunkMessage(message.chunkId)) return;
                this.workerQueueSaturated = false;
                this.markChunkStarted(message.chunkId);
                this.markChunkActivity(message.chunkId);
                this.updateTranscribingProgress();
                // Once one inference is genuinely active, keep at most one
                // replaceable look-ahead window queued behind it.
                this.maybeProcessNextChunk();
                break;
            }

            case 'heartbeat': {
                if (!this.transcribing || !this.isCurrentChunkMessage(message.chunkId)) return;
                this.markChunkActivity(message.chunkId);
                this.updateTranscribingProgress();
                if (message.data?.partialText) {
                    this.emitProvisionalChunkUpdate(message.chunkId, message.data.partialText);
                }
                break;
            }

            case 'dropped': {
                if (!this.transcribing || !this.isCurrentChunkMessage(message.chunkId)) return;
                if (message.data?.reason === 'worker-poisoned') {
                    this.recoverFromPoisonedWorker({
                        status: 'worker-poisoned',
                        data: { reason: 'worker-poisoned' },
                    });
                    break;
                }
                const droppedChunkId = message.chunkId;
                const offset = typeof droppedChunkId === 'number'
                    ? this.chunkOffsets.get(droppedChunkId)
                    : undefined;
                const reason = message.data?.reason || 'worker-queue-drop';
                this.dropChunk(droppedChunkId);
                let expiredAudioSeconds = 0;
                if (reason === 'queue-full' || reason === 'queue-replaced') {
                    // The worker still owns one active and one queued window.
                    // Rewind for eventual coverage, but do not resubmit until
                    // the queued window actually starts and frees capacity.
                    // Supersession may improve live responsiveness, but it must
                    // never turn the replaced ASMR window into a permanent gap.
                    this.workerQueueSaturated = true;
                }
                if (typeof offset === 'number') {
                    // Requeue the unprocessed range on the next scheduler pass.
                    const requestedResume = Math.max(
                        0,
                        Math.min(this.transcribedUpTo, offset),
                    );
                    const clamped = this.clampResumeToAvailablePcm(requestedResume);
                    this.transcribedUpTo = clamped.resumeFrom;
                    expiredAudioSeconds = clamped.droppedSeconds;
                }
                if (expiredAudioSeconds === 0) {
                    this.reportLiveLag(reason);
                }
                if (!this.workerQueueSaturated) this.maybeProcessNextChunk();
                break;
            }

            case 'worker-poisoned': {
                this.recoverFromPoisonedWorker(message);
                break;
            }

            case 'load-failed': {
                this.recoverFromFailedWorkerLoad(message);
                break;
            }

            case 'complete': {
                if (!this.transcribing) return;
                const complete = message as WorkerCompleteMessage;
                if (!this.isCurrentChunkMessage(complete.chunkId)) return;
                const completeOffset = typeof complete.chunkId === 'number'
                    ? this.chunkOffsets.get(complete.chunkId)
                    : undefined;
                const completeAdvance = typeof complete.chunkId === 'number'
                    ? this.chunkAdvances.get(complete.chunkId)
                    : undefined;
                const completeStartedAt = typeof complete.chunkId === 'number'
                    ? this.chunkStartedAt.get(complete.chunkId)
                    : undefined;
                this.recordChunkThroughput(completeStartedAt, completeAdvance);
                this.recordInferenceDuration(complete.data?.inferenceElapsedMs);
                this.dropChunk(complete.chunkId);
                this.workerHasCompletedInference = true;
                // A completed inference proves the replacement worker/backend
                // is healthy. Only now clear consecutive recovery accounting;
                // "started" and token heartbeats can precede another timeout.
                this.chunkStallRecoveryCount = 0;
                this.consecutiveInferenceTimeouts = 0;
                this.markChunkActivity();
                // Worker sends raw chunks + fullText; host processes
                const fullText = this.cleanText(complete.data?.text || '');
                const safeFullText = isWhisperHallucinationText(fullText) ? '' : fullText;
                const timingQuality: 'word' | 'segment' = complete.data?.wordTimestamps === true
                    ? 'word'
                    : 'segment';
                const processed = processRawChunks(complete.data?.rawChunks, fullText, timingQuality);
                if (this.timingQuality !== 'segment') {
                    this.timingQuality = timingQuality;
                }
                const segments = this.parseSegments(processed, timingQuality);
                if (typeof completeOffset === 'number' && typeof completeAdvance === 'number') {
                    const inputRms = Number(complete.data?.inputRms) || 0;
                    // A non-silent window that produced no usable text is not
                    // equivalent to proven silence, so advance only halfway and
                    // let a later full-length window retry with more context.
                    //
                    // This must stay strictly bounded. The window still cost a
                    // full encoder pass, so crediting half of it means the model
                    // has to sustain >2x realtime just to break even — and ASMR
                    // is mostly non-speech (breathing, tapping, ambience), so an
                    // unbounded version of this rule collapses throughput and
                    // ultimately makes the ring buffer drop audio. Hence: only
                    // above an ambience-level RMS floor, only once per region,
                    // and never while already behind the playhead.
                    const retryQuietRegion = !safeFullText
                        && segments.length === 0
                        && inputRms > QUIET_RETRY_MIN_RMS
                        && this.lastBacklogSeconds <= 0
                        && !this.quietRetriedOffsets.has(completeOffset);
                    const coveredAdvance = retryQuietRegion
                        ? Math.max(1, completeAdvance / 2)
                        : completeAdvance;
                    const completedEnd = Math.min(
                        this.pcmDuration,
                        completeOffset + coveredAdvance,
                    );
                    this.processedRanges = addWhisperCoverage(
                        this.processedRanges,
                        completeOffset,
                        completedEnd,
                    );
                    this.unavailableRanges = subtractWhisperCoverage(
                        this.unavailableRanges,
                        completeOffset,
                        completedEnd,
                    );
                    if (retryQuietRegion) {
                        this.quietRetriedOffsets.add(completeOffset);
                        this.transcribedUpTo = Math.min(this.transcribedUpTo, completedEnd);
                        Logger.debug('[Whisper] Retrying a quiet window with wider neighbouring context', {
                            retryFrom: completedEnd,
                            inputRms,
                        });
                    }
                }
                Logger.debug(`[Whisper] Complete chunk ${complete.chunkId}: ${segments.length} segments, text="${fullText?.slice(0, 50)}"`);
                const chunkText = safeFullText;
                if (chunkText) {
                    Logger.log(`[Whisper][Chunk ${complete.chunkId}] ${chunkText}`);
                }
                this.mergeSegments(segments, { preferNew: true });
                this.logNewTranscriptSegments('complete');
                this.updateTranscribingProgress();
                const latest = this.segments[this.segments.length - 1];
                EventBus.emit('whisper:update', {
                    text: latest?.text || safeFullText,
                    segments: [...this.segments],
                    final: this.pendingChunks === 0,
                    sourceLanguageHint: getWhisperSourceLanguageHint(this.getExecutionSettings().language),
                    outputLanguageHint: getWhisperOutputLanguageHint(this.getExecutionSettings()),
                    chunkIndex: complete.chunkId,
                    live: true,
                    source: 'complete',
                    timingQuality: this.timingQuality || 'segment',
                });

                // Persist on the normal trailing throttle. Forced checkpoints
                // are reserved for stop/recovery/finalization so long tracks do
                // not rewrite the cumulative transcript on every short chunk.
                if (this.processedRanges.length > 0) {
                    this.queueCacheCheckpoint();
                    if (this.segments.length > 0) void this.translateAhead();
                }
                this.maybeFinalizeTranscript();
                break;
            }

            case 'gpu-device-lost': {
                this.releaseLoadLease();
                const deviceLostMsg = message.data?.message || 'GPU device lost';
                Logger.error('[Whisper] Fatal GPU device loss:', deviceLostMsg);
                EventBus.emit('gpu:device-lost', { worker: 'whisper' as const });
                if (this.transcribing && this.worker) {
                    this.recoverFromPoisonedWorker({
                        status: 'worker-poisoned',
                        data: {
                            reason: 'gpu-device-lost',
                            message: deviceLostMsg,
                            gpuFailure: true,
                        },
                    });
                } else {
                    this.gpuCrashed = true;
                    this.failPinnedSelection(I18n.t('whisperGpuCrashed'), 'gpu-device-lost');
                }
                break;
            }

            case 'error': {
                const errorChunkId = (message as WorkerErrorMessage).chunkId;
                if (typeof errorChunkId === 'number' && !this.isCurrentChunkMessage(errorChunkId)) {
                    Logger.debug('[Whisper] Ignoring stale chunk error:', {
                        chunkId: errorChunkId,
                        message: message.data?.message,
                    });
                    break;
                }
                this.releaseLoadLease();
                const errMsg = message.data?.message || I18n.t('whisperUnknownError');
                if (typeof errorChunkId === 'number') {
                    this.dropChunk(errorChunkId);
                }
                const reportedGpuFailure = (message as WorkerErrorMessage).data?.gpuFailure === true;
                const isGpuError = this.isGpuErrorMessage(errMsg) || reportedGpuFailure;
                const isExplicitDeviceLoss = this.isExplicitDeviceLossMessage(errMsg);
                Logger.error('[Whisper] Worker error:', errMsg);
                if (isGpuError) {
                    this.gpuCrashed = true;
                    if (isExplicitDeviceLoss) {
                        EventBus.emit('gpu:device-lost', { worker: 'whisper' as const });
                    }
                }
                const displayMsg = isGpuError
                    ? I18n.t('whisperGpuCrashed')
                    : I18n.format('whisperTranscriptionError', { message: errMsg });
                this.failPinnedSelection(displayMsg, 'worker-message-error');
                break;
            }

            default:
                break;
        }
    }

    private maybeFinalizeTranscript(): void {
        if (!this.finalizeOnIdle || this.pendingChunks > 0) return;
        this.finalizeOnIdle = false;
        const totalSeconds = Math.max(this.pcmDuration, this.audio?.duration || 0);
        const playbackSeconds = this.audio?.currentTime || 0;
        const coverage = summarizeWhisperCoverage({
            origin: this.coverageOrigin,
            processed: this.processedRanges,
            unavailable: this.unavailableRanges,
        }, playbackSeconds, totalSeconds);
        const fullyCovered = coverage.complete;
        const text = this.segments.map((segment) => segment.text).join(' ');

        this.transcribing = false;
        EventBus.emit('whisper:transcribing', { active: false });
        this.stopProcessingLoop();
        this.stopLiveAudioCapture();
        this.detachAudioListeners();
        this.clearChunkTracking({ resetRecovery: true, resetChunkCounter: false });
        this.flushCacheCheckpoint(fullyCovered);
        this.logNewTranscriptSegments('final');
        let statusMessage: string;
        if (fullyCovered) {
            statusMessage = I18n.t('whisperComplete');
            EventBus.emit('whisper:complete', { text });
            AppStore.setWhisperState(buildWhisperCompletionState({
                completeMessage: statusMessage,
                currentTrackSrc: this.currentTrackSrc,
                playbackSeconds,
                totalSeconds,
                coverageOrigin: this.coverageOrigin,
                processedRanges: this.processedRanges,
                unavailableRanges: this.unavailableRanges,
                timingQuality: this.timingQuality,
            }));
        } else {
            statusMessage = I18n.format('whisperPartialProgress', {
                processed: Math.round(coverage.processedSeconds),
                through: Math.round(coverage.processedThroughSeconds),
                total: Math.round(totalSeconds),
                missing: Math.round(coverage.missingSeconds),
            });
            AppStore.setWhisperState(buildWhisperPartialState({
                partialMessage: statusMessage,
                currentTrackSrc: this.currentTrackSrc,
                playbackSeconds,
                totalSeconds,
                coverageOrigin: this.coverageOrigin,
                processedRanges: this.processedRanges,
                unavailableRanges: this.unavailableRanges,
                timingQuality: this.timingQuality,
            }));
        }
        if (!this.autoTranscribeWorkId) this.setButtonsActive(false);
        this.showStatus(
            `<span class="whisper-loading-indicator">${this.escapeHtml(statusMessage)}</span>`,
        );
        this.releasePcmBuffer();
        this.activeRunSettings = null;
        this.scheduleIdleUnload();
    }

    private isSignificantUpdate(oldText: string, newText: string): boolean {
        const oldTrim = oldText.trim();
        const newTrim = newText.trim();
        if (oldTrim === newTrim) return false;
        return true;
    }

    private normalizeSegmentText(text: string): string {
        return this.cleanText(text)
            .toLowerCase()
            .replace(/[^a-z0-9\u3040-\u30ff\u3400-\u9fff]+/g, '');
    }

    private isNearDuplicateText(a: string, b: string): boolean {
        const normA = this.normalizeSegmentText(a);
        const normB = this.normalizeSegmentText(b);
        if (!normA || !normB) return false;
        if (normA === normB) return true;

        const shorter = normA.length <= normB.length ? normA : normB;
        const longer = normA.length <= normB.length ? normB : normA;
        if (shorter.length < 12) return false;

        return longer.includes(shorter) && (shorter.length / longer.length) >= 0.75;
    }

    private transcriptLogKey(seg: WhisperSegment): string {
        const start = Number.isFinite(seg.start) ? Math.round(seg.start * 100) : -1;
        const end = Number.isFinite(seg.end) ? Math.round(seg.end * 100) : -1;
        return `${start}|${end}|${seg.text}`;
    }

    private logNewTranscriptSegments(source: 'update' | 'complete' | 'final' | 'cache'): void {
        for (const seg of this.segments) {
            const key = this.transcriptLogKey(seg);
            if (this.loggedTranscriptKeys.has(key)) continue;
            this.loggedTranscriptKeys.add(key);

            const start = Number.isFinite(seg.start) ? seg.start.toFixed(2) : '?';
            const end = Number.isFinite(seg.end) ? seg.end.toFixed(2) : '?';
            const line = `[Whisper][Transcript][${source}] [${start}-${end}s] ${seg.text}`;
            Logger.log(line);
            // Keep transcript visibility even when debug logging is disabled.
            console.log(line);

            // Log word timings if available
            if (seg.words && seg.words.length > 0) {
                const wordTimings = seg.words.map(w =>
                    `${w.text}(${w.start.toFixed(1)}-${w.end.toFixed(1)})`
                ).join(' ');
                Logger.debug(`[Whisper][Words] ${wordTimings}`);
            }
        }
    }

    private shouldCollapseAdjacentDuplicate(prev: WhisperSegment, next: WhisperSegment): boolean {
        if (!this.isNearDuplicateText(prev.text, next.text)) return false;
        const startDelta = Math.abs(prev.start - next.start);
        const overlaps = next.start <= prev.end + 0.3;
        return startDelta <= 0.8 || overlaps;
    }

    private mergeSegments(newSegments: WhisperSegment[], options?: { preferNew?: boolean }): void {
        if (!newSegments.length) return;

        const preferNew = options?.preferNew === true;

        for (const rawSeg of newSegments) {
            if (!rawSeg.text || this.isNoiseOnly(rawSeg.text)) continue;

            // Match by start time first (same-chunk update → complete).
            // A short chunk-boundary fragment (e.g. 0.5s "はい") must not match
            // and replace a long cached segment (e.g. 8s full sentence).
            const matchIdx = this.segments.findIndex(existing => {
                if (Math.abs(existing.start - rawSeg.start) >= 0.3) return false;
                const eDur = existing.end - existing.start;
                const nDur = rawSeg.end - rawSeg.start;
                if (eDur > 1 && nDur > 0 && nDur / eDur < 0.3) return false;
                return true;
            });

            if (matchIdx >= 0) {
                const existing = this.segments[matchIdx];
                const existingText = existing.text.trim();
                const nextText = rawSeg.text.trim();
                if ((preferNew || nextText.length >= existingText.length) && this.isSignificantUpdate(existingText, nextText)) {
                    // Guard: don't replace a long segment with much shorter text
                    // (chunk-boundary overlap can produce truncated re-transcriptions)
                    if (existingText.length <= 4 || nextText.length >= existingText.length * 0.5) {
                        this.segments[matchIdx] = rawSeg;
                    }
                }
                this.lastSegmentEnd = Math.max(this.lastSegmentEnd, rawSeg.end, existing.end);
                continue;
            }

            // ── Clip new segment to avoid overlapping with existing segments ──
            // Whisper chunks overlap by design (stride); the overlap region gets
            // re-transcribed with different text.  Prefer the earlier chunk's text
            // (already displayed) and only keep the non-overlapping portion.
            let seg: WhisperSegment = rawSeg;
            let clipTo = rawSeg.start;
            for (const existing of this.segments) {
                if (existing.start < rawSeg.end && existing.end > rawSeg.start) {
                    clipTo = Math.max(clipTo, existing.end);
                }
            }
            if (clipTo > rawSeg.start) {
                const clipped = this.clipSegmentStart(rawSeg, clipTo);
                if (!clipped) {
                    this.lastSegmentEnd = Math.max(this.lastSegmentEnd, rawSeg.end);
                    continue; // fully overlapped — skip
                }
                seg = clipped;
            }

            // Don't push fragments that are temporally contained within a
            // much longer existing segment (chunk-boundary overlap artifacts).
            const isContained = this.segments.some(existing => {
                const eDur = existing.end - existing.start;
                const nDur = seg.end - seg.start;
                return eDur > nDur * 2
                    && seg.start >= existing.start - 0.5
                    && seg.end <= existing.end + 0.5;
            });
            if (isContained) {
                this.lastSegmentEnd = Math.max(this.lastSegmentEnd, seg.end);
                continue;
            }

            // Reverse containment: remove existing shorter segments that the
            // new (longer) segment fully contains. This handles the case where
            // a short fragment was added first, then a longer chunk arrives later
            // covering the same audio region.
            const nDur = seg.end - seg.start;
            if (nDur > 2) {
                for (let i = this.segments.length - 1; i >= 0; i--) {
                    const existing = this.segments[i];
                    const eDur = existing.end - existing.start;
                    if (nDur > eDur * 2
                        && existing.start >= seg.start - 0.5
                        && existing.end <= seg.end + 0.5) {
                        this.segments.splice(i, 1);
                    }
                }
            }

            this.segments.push(seg);
            this.lastSegmentEnd = Math.max(this.lastSegmentEnd, seg.end);
        }

        // Sort segments by start time to ensure proper ordering
        this.segments.sort((a, b) => a.start - b.start);

        // Collapse near-duplicate segments (overlapping updates)
        if (this.segments.length > 1) {
            const deduped: WhisperSegment[] = [];

            for (const seg of this.segments) {
                const prev = deduped[deduped.length - 1];
                if (prev && Math.abs(prev.start - seg.start) < 0.25) {
                    const prevDur = prev.end - prev.start;
                    const segDur = seg.end - seg.start;
                    // Duration mismatch: keep the longer segment (drop the fragment)
                    if (prevDur > 1 && segDur > 0 && segDur / prevDur < 0.3) {
                        continue; // drop seg (fragment), keep prev
                    }
                    if (segDur > 1 && prevDur > 0 && prevDur / segDur < 0.3) {
                        deduped[deduped.length - 1] = seg; // replace prev (fragment) with seg
                        continue;
                    }
                    const prevText = prev.text.trim();
                    const segText = seg.text.trim();
                    if (this.isSignificantUpdate(prevText, segText) && (segText.length > prevText.length || preferNew)) {
                        // Guard: don't replace with much shorter text (chunk-boundary artifact)
                        if (prevText.length <= 4 || segText.length >= prevText.length * 0.5) {
                            deduped[deduped.length - 1] = seg;
                        }
                    }
                    continue;
                }
                if (prev && this.shouldCollapseAdjacentDuplicate(prev, seg)) {
                    const prevText = prev.text.trim();
                    const segText = seg.text.trim();
                    if ((preferNew || segText.length >= prevText.length) && (prevText.length <= 4 || segText.length >= prevText.length * 0.5)) {
                        deduped[deduped.length - 1] = {
                            ...seg,
                            start: Math.min(prev.start, seg.start),
                            end: Math.max(prev.end, seg.end),
                        };
                    } else {
                        deduped[deduped.length - 1] = {
                            ...prev,
                            end: Math.max(prev.end, seg.end),
                        };
                    }
                    continue;
                }
                deduped.push(seg);
            }
            this.segments = deduped;
        }

        // A decoder loop may emit fewer than the per-result threshold in each
        // disjoint worker window. Reapply the conservative cap to the cumulative
        // timeline so the run remains bounded without losing its temporal ends.
        this.segments = capRollingTranscriptRepetition(this.segments);

        const last = this.segments[this.segments.length - 1];
        if (last) {
            this.lastSegmentEnd = Math.max(this.lastSegmentEnd, last.end);
        }

        // Final summary
        if (newSegments.length > 0) {
            Logger.debug(
                `[Whisper] Merge complete: ${this.segments.length} total segments, ` +
                `${this.lastSegmentEnd.toFixed(1)}s transcribed`
            );
        }
    }

    /**
     * Clip a segment's start to `clipTo`, removing words that fall before
     * the clip point.  Returns null if the entire segment is clipped away.
     */
    private clipSegmentStart(seg: WhisperSegment, clipTo: number): WhisperSegment | null {
        if (clipTo >= seg.end) return null;

        if (seg.words && seg.words.length > 0) {
            // Keep words whose end extends past the clip point
            const keptWords = seg.words.filter(w => w.end > clipTo);
            if (keptWords.length === 0) return null;

            const isCJK = /[\u3040-\u30ff\u4e00-\u9fff]/.test(keptWords[0].text);
            const joinChar = isCJK ? '' : ' ';
            return {
                ...seg,
                start: Math.max(clipTo, keptWords[0].start),
                text: keptWords.map(w => w.text).join(joinChar).trim(),
                words: keptWords,
            };
        }

        // No word timestamps — just adjust start time
        return { ...seg, start: clipTo };
    }

    private wordTimestampDiagLogged = false;

    private applyLanguageAwareCorrections(text: string): string {
        const language = this.getExecutionSettings().language;
        // The glossary is Japanese-specific and contains replacements that are
        // valid Chinese vocabulary. Never run it for explicit Chinese/other
        // sources, or for auto-detected Han-only Chinese output.
        if (language && language !== 'japanese') return text;
        if (!language && isChinese(text)) return text;
        return correctWhisperText(text);
    }

    private parseSegments(
        raw: ChunkEntry[] | ProcessedSegment[] | undefined,
        timingQuality: 'word' | 'segment' = 'segment',
    ): WhisperSegment[] {
        if (!raw) return [];
        const segments: WhisperSegment[] = [];
        let realWordCount = 0;
        for (const item of raw) {
            const text = this.applyLanguageAwareCorrections(this.cleanText(item.text || ''));
            const ts = item.timestamp || [null, null];
            const start = ts[0];
            const end = ts[1];
            if (!text) continue;
            if (start == null && end == null) continue;
            const safeStart = Number.isFinite(start as number) ? Number(start) : Number(end ?? 0);
            const safeEndRaw = Number.isFinite(end as number) ? Number(end) : safeStart;
            let safeEnd = Math.max(safeStart, safeEndRaw);
            if (!Number.isFinite(safeStart) || !Number.isFinite(safeEnd)) continue;
            // Fix zero-duration segments: estimate ~150ms per CJK character
            if (safeEnd === safeStart) {
                safeEnd = safeStart + text.length * 0.15;
            }

            // Prefer real word timestamps from the worker (cross-attention aligned)
            let words: WhisperWord[] | undefined;
            const rawWords = timingQuality === 'word'
                ? item.words as ChunkWordEntry[] | undefined
                : undefined;
            if (rawWords?.length) {
                words = rawWords
                    .filter(w => w.text && w.start != null)
                    .map(w => ({
                        text: this.cleanText(w.text),
                        start: Number(w.start),
                        end: Number(w.end ?? w.start),
                    }))
                    .filter(w => !!w.text);
                if (words.length === 0) words = undefined;
                else realWordCount++;
            }

            segments.push({ start: safeStart, end: safeEnd, text, words });
        }
        if (!this.wordTimestampDiagLogged && segments.length > 0) {
            this.wordTimestampDiagLogged = true;
            Logger.log(
                timingQuality === 'word'
                    ? `[Whisper] Word timestamps: ${realWordCount} exact (of ${segments.length} segments)`
                    : `[Whisper] Segment timestamps only (${segments.length} segments); exact word karaoke disabled`,
            );
            if (realWordCount > 0) {
                const sample = segments.find(s => s.words && s.words.length > 1);
                if (sample) {
                    Logger.log(`[Whisper] Sample word timestamps: "${sample.text.slice(0, 30)}" → ${sample.words!.slice(0, 3).map(w => `"${w.text}"@${w.start.toFixed(2)}-${w.end.toFixed(2)}`).join(', ')}`);
                }
            }
        }
        return segments;
    }

    // ------------------------------------------------------------------------
    // Text cleanup
    // ------------------------------------------------------------------------

    private cleanText(text: string): string {
        return sanitizeWhisperText(text);
    }

    /** Whisper-generated non-speech annotations that should be dropped. */
    private static readonly NOISE_RE = /^\s*[\[\]()（）「」]*\s*(?:音楽|音乐|音樂|拍手|掌声|掌聲|笑声|笑聲|哭声|哭聲|叹气|嘆氣|静音|靜音|効果音|music|laughter|applause|silence|inaudible|noise|ドラゴンの音|スタッフ)\s*[\[\]()（）「」.!。！]*\s*$/i;

    private isNoiseOnly(text: string): boolean {
        return Whisper.NOISE_RE.test(text) || isWhisperHallucinationText(text);
    }

    // ------------------------------------------------------------------------
    // Cache handling
    // ------------------------------------------------------------------------

    /**
     * Apply current correction/noise policy to old cache entries before they
     * can re-enter learner UI. Returns a detached copy so reads do not mutate a
     * shared 90-day cache object in place.
     */
    private sanitizeCachedTranscript(
        cached: CachedTranscript | null | undefined,
        cacheKey?: string,
    ): CachedTranscript | null {
        const { transcript, changed } = sanitizeWhisperCachedTranscript(cached, {
            cleanText: text => this.cleanText(text),
            correctText: text => this.applyLanguageAwareCorrections(text),
            isNoiseOnly: text => this.isNoiseOnly(text),
        });
        if (cacheKey && !transcript) {
            SharedCache.delete(cacheKey);
            Logger.debug('[Whisper] Removed an unusable cached transcript');
        } else if (changed && transcript && cacheKey) {
            SharedCache.set(cacheKey, transcript, CACHE_TTL_MS);
            Logger.debug('[Whisper] Migrated cached transcript to current timing/coverage metadata');
        }
        return transcript;
    }

    private hydrateCachedTranscript(cached: CachedTranscript): void {
        this.segments = restoreRollingTranscriptRepetitionRuns(
            cached.segments,
            cached.rollingRepetitionRuns,
        );
        this.lastSegmentEnd = cached.segments.at(-1)?.end || 0;
        this.timingQuality = cached.timingQuality || 'segment';
        this.processedRanges = normalizeWhisperCoverage(cached.processedRanges);
        this.unavailableRanges = normalizeWhisperCoverage(cached.unavailableRanges);
        this.coverageOrigin = Math.max(0, cached.coverageOrigin || 0);
    }

    private emitCachedTranscriptUpdate(cached: CachedTranscript, language: string): void {
        EventBus.emit('whisper:update', {
            text: cached.segments.at(-1)?.text || cached.text,
            segments: cached.segments,
            final: !!cached.complete,
            sourceLanguageHint: getWhisperSourceLanguageHint(language),
            outputLanguageHint: cached.subtask === 'translate'
                ? 'en'
                : getWhisperSourceLanguageHint(language),
            fromCache: true,
            live: false,
            source: 'cache',
            timingQuality: cached.timingQuality || 'segment',
        });
    }

    /**
     * Check cache for a track and emit whisper:update immediately if found.
     * Called from handleTrackChange() to avoid the 500ms scheduleAutoStart delay
     * for cached transcripts — LearnerSubtitles can render in the same microtask.
     */
    private emitCachedSnapshotIfAvailable(src: string): void {
        const settings = this.getExecutionSettings();
        if (!settings.cacheTranscripts) return;

        const identity = this.buildCacheIdentity(src, settings);
        const key = this.buildCacheKey(src, settings);
        const cached = this.sanitizeCachedTranscript(
            SharedCache.get<CachedTranscript>(key),
            key,
        );
        if (!cached) return;

        // Verify identity (collision check) — old entries without sourceIdentity are accepted
        if (cached.sourceIdentity && cached.sourceIdentity !== identity) return;

        // Pre-populate Whisper state so startTranscription() finds segments ready.
        this.hydrateCachedTranscript(cached);
        this.currentCacheSource = src;
        this.currentCacheKey = key;
        this.currentCacheIdentity = identity;

        if (cached.segments.length > 0) {
            this.emitCachedTranscriptUpdate(cached, settings.language);
            Logger.debug('[Whisper] Emitted cached snapshot immediately on track change');
        } else {
            Logger.debug('[Whisper] Hydrated coverage-only checkpoint for resume');
        }
    }

    /** Build the identity string (pre-hash) for a transcript cache entry. */
    private buildCacheIdentity(src: string, settings: WhisperSettings): string {
        return JSON.stringify([
            'whisper-transcript',
            TRANSCRIPT_CACHE_POLICY_VERSION,
            src,
            settings.model,
            settings.backend,
            settings.executionDevice,
            settings.encoderDtype,
            settings.decoderDtype,
            settings.multilingual,
            settings.subtask,
            settings.language,
            settings.chunkLengthS,
            settings.strideLengthS,
            settings.noRepeatNgramSize,
            settings.repetitionPenalty,
        ]);
    }

    private buildCacheKey(src: string, settings: WhisperSettings): string {
        return CacheKeys.whisperTranscript(this.buildCacheIdentity(src, settings));
    }

    private clearCacheCheckpointTimer(): void {
        if (this.cacheCheckpointTimer === null) return;
        clearTimeout(this.cacheCheckpointTimer);
        this.cacheCheckpointTimer = null;
    }

    private queueCacheCheckpoint(): void {
        if (!this.currentCacheKey || this.processedRanges.length === 0) return;
        const remaining = CACHE_CHECKPOINT_INTERVAL_MS - (Date.now() - this.lastPersistAt);
        if (remaining <= 0) {
            this.persistCache();
            return;
        }
        if (this.cacheCheckpointTimer !== null) return;
        this.cacheCheckpointTimer = window.setTimeout(() => {
            this.cacheCheckpointTimer = null;
            this.persistCache();
        }, remaining);
    }

    private flushCacheCheckpoint(complete: boolean): void {
        this.clearCacheCheckpointTimer();
        this.persistCache(complete, true);
    }

    private persistCache(complete = false, force = false): void {
        const cacheKey = this.currentCacheKey;
        if (!cacheKey || this.processedRanges.length === 0) return;
        const settings = this.getExecutionSettings();
        if (!settings.cacheTranscripts) return;

        // Throttle trailing non-final writes. Recovery,
        // stop, and finalization may force a checkpoint.
        const now = Date.now();
        if (!complete && !force && now - this.lastPersistAt < CACHE_CHECKPOINT_INTERVAL_MS) return;

        const audioDuration = this.audio && Number.isFinite(this.audio.duration)
            ? Math.max(0, this.audio.duration)
            : 0;
        const cached = this.sanitizeCachedTranscript(
            SharedCache.get<CachedTranscript>(cacheKey),
            cacheKey,
        );
        const existing = cached?.sourceIdentity
            && cached.sourceIdentity !== this.currentCacheIdentity
            ? null
            : cached;
        const decision = buildWhisperCacheCheckpoint({
            existing,
            segments: this.segments,
            model: this.getEffectiveModelId(),
            subtask: settings.subtask,
            language: settings.language,
            createdAt: now,
            requestedComplete: complete,
            timingQuality: this.timingQuality,
            processedRanges: this.processedRanges,
            unavailableRanges: this.unavailableRanges,
            coverageOrigin: this.coverageOrigin,
            playbackSeconds: this.audio?.currentTime || 0,
            expectedDuration: Math.max(this.pcmDuration, audioDuration),
            sourceIdentity: this.currentCacheIdentity || undefined,
        });
        if (decision.action === 'preserve-existing') {
            Logger.warn('[Whisper] Preserving a more complete transcript at the effective-model cache key', {
                existingComplete: decision.existingComplete,
                existingCoverageEnd: decision.existingCoverageEnd,
                currentCoverageEnd: decision.currentCoverageEnd,
            });
            return;
        }

        const payload = decision.payload;
        SharedCache.set(cacheKey, payload, CACHE_TTL_MS);
        this.lastPersistAt = now;
        if (payload.segments.length > 0) {
            this.updateTranscriptIndex(cacheKey, payload);
            void this.ensureTranslatedTranscript(payload, settings);
        }
        Logger.debug('[Whisper] Cached transcript:', { segments: this.segments.length });
    }


    private getTrackIdentity(): { trackKey: string; title?: string; workId?: string; duration?: number } {
        const track = this.bridge.currentTrack;
        const trackKey = track?.hash || this.resolveTrackUrl(track) || this.currentTrackSrc || '';
        const title = track?.title || track?.workTitle || '';
        const workId = this.bridge.currentWorkId || undefined;
        const duration = typeof track?.duration === 'number' ? track.duration : undefined;
        return { trackKey, title, workId, duration };
    }

    private updateTranscriptIndex(cacheKey: string, payload: CachedTranscript): void {
        const { trackKey, title, workId, duration } = this.getTrackIdentity();
        if (!trackKey) return;

        const entry: TranscriptIndexEntry = {
            cacheKey,
            trackKey,
            trackTitle: title,
            workId,
            model: payload.model,
            subtask: payload.subtask,
            language: payload.language,
            updatedAt: Date.now(),
            duration,
        };

        const indexKey = CacheKeys.whisperIndex();
        const index = SharedCache.get<Record<string, TranscriptIndexEntry[]>>(indexKey) || {};
        const list = (index[trackKey] || []).filter((e) => e.cacheKey !== cacheKey);
        list.push(entry);
        index[trackKey] = list.slice(-5);
        SharedCache.set(indexKey, index, CACHE_TTL_MS);
        EventBus.emit('whisper:cache-updated', { trackKey, cacheKey });
    }

    private async ensureTranslatedTranscript(payload: CachedTranscript, settings: WhisperSettings): Promise<void> {
        if (!payload.complete) return;

        const plan = this.getTranslationPlan(settings);
        if (!plan) return;
        const { sourceLang, targetLang } = plan;

        const cacheKey = this.currentCacheKey;
        const translationKey = this.beginTranscriptTranslation(cacheKey, targetLang, payload);
        if (!cacheKey || !translationKey) return;
        try {
            const texts = payload.segments.map((seg) => seg.text);
            const translatable = this.collectTranslatableSegments(payload.segments, targetLang, settings);
            if (translatable.length === 0) return;
            const transcriptKey = `whisper:transcript:${cacheKey}:${targetLang}`;
            const translatedSubset = await TranslationService.translateBatch(translatable.map(item => item.text), targetLang, {
                preserveRequestedTarget: true,
                priority: Priority.NORMAL,
                cancellable: true,
                cancellableKey: transcriptKey,
                sourceLanguageHint: sourceLang || 'auto',
            });
            const translated = [...texts];
            translatable.forEach((item, index) => {
                translated[item.index] = translatedSubset[index] || item.text;
            });
            const translatedSegments: WhisperSegment[] = payload.segments.map((seg, idx) => ({
                ...seg,
                text: translated[idx] || seg.text,
            }));
            const translatedPayload = {
                text: translated.join(' '),
                lrc: buildLrcFromSegments(translatedSegments),
                vtt: buildVttFromSegments(translatedSegments),
            };

            payload.translations = {
                ...(payload.translations || {}),
                [targetLang]: translatedPayload,
            };

            this.warmChineseJapaneseTranslations(texts, sourceLang, targetLang, transcriptKey);

            SharedCache.set(cacheKey, payload, CACHE_TTL_MS);
            this.updateTranscriptIndex(cacheKey, payload);
            Logger.debug('[Whisper] Cached translated transcript:', { lang: targetLang, segments: translatedSegments.length });
        } catch (err) {
            Logger.warn('[Whisper] Failed to translate transcript:', err);
        } finally {
            this.translationInFlight.delete(translationKey);
        }
    }

    private beginTranscriptTranslation(
        cacheKey: string | null,
        targetLang: string,
        payload: CachedTranscript,
    ): string | null {
        if (!cacheKey || payload.translations?.[targetLang]) return null;
        const translationKey = `${cacheKey}:${targetLang}`;
        if (this.translationInFlight.has(translationKey)) return null;
        this.translationInFlight.add(translationKey);
        return translationKey;
    }

    private collectTranslatableSegments(
        segments: WhisperSegment[],
        targetLang: string,
        settings: WhisperSettings,
    ): Array<{ text: string; index: number }> {
        return segments
            .map((segment, index) => ({ text: segment.text, index }))
            .filter(({ text }) => this.shouldTranslateText(text, targetLang, settings));
    }

    private warmChineseJapaneseTranslations(
        texts: string[],
        sourceLang: ReturnType<typeof normalizeLanguageCode>,
        targetLang: string,
        transcriptKey: string,
    ): void {
        if (targetLang === 'ja' || !isChineseSourceHint(sourceLang)) return;
        const chineseTexts = texts.filter(text =>
            /[\u4e00-\u9fff]/.test(text) && !/[\u3040-\u309f\u30a0-\u30ff]/.test(text)
        );
        if (chineseTexts.length === 0) return;
        void TranslationService.translateBatch(chineseTexts, 'ja', {
            priority: Priority.NORMAL,
            cancellable: true,
            cancellableKey: `${transcriptKey}:ja`,
            sourceLanguageHint: 'zh',
        }).catch(() => { /* cache warmup is best-effort */ });
    }

    // ------------------------------------------------------------------------
    // Live per-segment translation
    // ------------------------------------------------------------------------

    /**
     * Pre-translate ALL available segments so translations are ready before display.
     * Called after each whisper chunk completes. translate() deduplicates and caches,
     * so re-submitting already-translated segments is effectively free.
     */
    private async translateAhead(): Promise<void> {
        const plan = this.getTranslationPlan(this.getExecutionSettings());
        if (!plan) return;
        const { settings, sourceLang, targetLang } = plan;
        const generation = ++this.translationGeneration;
        const cacheIdentity = this.currentCacheIdentity;

        // Collect untranslated segments.
        const toTranslate = this.segments.filter(
            (seg) => seg.start > this.translateAheadUpTo,
        );

        // Also include any segments not yet translated by count.
        const byCount = this.segments.slice(this.lastTranslatedSegmentCount);
        const combined = byCount.length > 0 ? byCount : toTranslate;
        if (combined.length === 0) return;
        const selected = combined.slice(0, TRANSLATE_AHEAD_MAX_SEGMENTS_PER_RUN);
        const liveKey = this.currentCacheKey || this.getTrackIdentity().trackKey || 'live';
        const aheadKey = `whisper:ahead:${liveKey}:${targetLang}`;
        const jaAheadKey = `${aheadKey}:ja`;

        // Drop stale queued/in-flight translate-ahead jobs so the newest audio context wins.
        for (const key of this.activeTranslationQueueKeys) {
            TranslationService.cancelPending({ cancellableKey: key });
        }
        this.activeTranslationQueueKeys = new Set([aheadKey, jaAheadKey]);

        // Use translateBatch() for bulk throughput — a single batch call is far faster than
        // N individual translate() calls (one GpuScheduler task vs N serialized tasks for local;
        // better request packing for remote).
        const primarySegments = selected.filter(seg => this.shouldTranslateText(seg.text, targetLang, settings));
        const texts = primarySegments.map(seg => seg.text);
        let primaryPromise: Promise<string[]> | null = null;

        if (texts.length > 0) {
            primaryPromise = TranslationService.translateBatch(texts, targetLang, {
                preserveRequestedTarget: true,
                priority: Priority.HIGH,
                cancellable: true,
                cancellableKey: aheadKey,
                sourceLanguageHint: sourceLang || 'auto',
            });
        }

        // Also pre-translate Chinese segments to 'ja' for LearnerMode primary display
        // (LearnerMode shows JA as primary line when source is Chinese)
        let jaPromise: Promise<string[]> | null = null;
        if (targetLang !== 'ja' && isChineseSourceHint(sourceLang)) {
            const cnTexts = selected
                .filter(seg => /[\u4e00-\u9fff]/.test(seg.text) && !/[\u3040-\u309f\u30a0-\u30ff]/.test(seg.text))
                .map(seg => seg.text);
            if (cnTexts.length > 0) {
                jaPromise = TranslationService.translateBatch(cnTexts, 'ja', {
                        priority: Priority.HIGH,
                        cancellable: true,
                        cancellableKey: jaAheadKey,
                        sourceLanguageHint: 'zh',
                    });
            }
        }

        const [primaryResult, jaResult] = await Promise.all([
            primaryPromise ? primaryPromise.catch(() => null) : Promise.resolve<string[] | null>([]),
            jaPromise ? jaPromise.catch(() => null) : Promise.resolve<string[] | null>([]),
        ]);
        if (generation !== this.translationGeneration || cacheIdentity !== this.currentCacheIdentity) return;

        const primarySucceeded = primaryPromise === null || (
            primaryResult !== null
            && primaryResult.length === texts.length
            && primaryResult.every((translated, index) => !!translated && translated !== texts[index])
        );
        const jaTexts = isChineseSourceHint(sourceLang)
            ? selected
                .filter(seg => /[\u4e00-\u9fff]/.test(seg.text) && !/[\u3040-\u309f\u30a0-\u30ff]/.test(seg.text))
                .map(seg => seg.text)
            : [];
        const jaSucceeded = jaPromise === null || (
            jaResult !== null
            && jaResult.length === jaTexts.length
            && jaResult.every((translated, index) => !!translated && translated !== jaTexts[index])
        );
        // Do not advance the retry cursor when either requested translation lane
        // fell back to source text. This is especially important for Chinese
        // source + Chinese UI, where only the auxiliary CN->JA lane is needed.
        if (!primarySucceeded || !jaSucceeded) return;

        const furthest = selected[selected.length - 1];
        const furthestIdx = this.segments.indexOf(furthest);
        if (furthestIdx >= 0) {
            this.lastTranslatedSegmentCount = Math.max(this.lastTranslatedSegmentCount, furthestIdx + 1);
        } else {
            this.lastTranslatedSegmentCount = Math.min(this.segments.length, this.lastTranslatedSegmentCount + selected.length);
        }
        this.translateAheadUpTo = Math.max(this.translateAheadUpTo, furthest.end);
        EventBus.emit('whisper:segment-translated', { count: selected.length });
    }

    private getTranslationPlan(settings: WhisperSettings): WhisperTranslationPlan | null {
        const translationEnabled = Config.get('translateMode') !== false
            || Config.get('translateCnToJp') === true;
        const targetLang = resolveLearnerSecondaryLanguage(
            Config.get('learnerSubtitleMode'),
            Config.get('subtitleLang'),
        ).toLowerCase();
        const sourceLang = normalizeLanguageCode(settings.language);
        if (!translationEnabled || !targetLang || targetLang === sourceLang) return null;
        return { settings, sourceLang, targetLang };
    }

    private shouldTranslateText(text: string, targetLang: string, settings: WhisperSettings): boolean {
        const target = normalizeLanguageCode(targetLang);
        const configuredSource = normalizeLanguageCode(settings.language);
        if (configuredSource) return configuredSource !== target;
        if (target === 'zh' && isChinese(text)) return false;
        if (target === 'ja' && /[\u3040-\u30ff]/.test(text)) return false;
        if (target === 'en' && /[a-z]/i.test(text) && !/[\u3040-\u30ff\u4e00-\u9fff]/.test(text)) return false;
        return true;
    }

    private resetTranslationAheadState(): void {
        this.translationGeneration++;
        for (const key of this.activeTranslationQueueKeys) {
            TranslationService.cancelPending({ cancellableKey: key });
        }
        this.activeTranslationQueueKeys.clear();
        this.lastTranslatedSegmentCount = 0;
        this.translateAheadUpTo = 0;
    }

    // ------------------------------------------------------------------------
    // Settings
    // ------------------------------------------------------------------------

    /**
     * The model ID that will actually be requested for the current device and
     * config. Used by Settings for download/status/cache-key display so it stays
     * in sync with the resolved exact execution plan.
     */
    public getEffectiveModelId(): string {
        return this.loadedPlan?.model
            ?? this.activeRunSettings?.model
            ?? this.getWhisperSettings().model;
    }

    /** The backend pinned for the active run, or the next resolved plan. */
    public getEffectiveBackend(): WhisperSettings['backend'] {
        return this.loadedPlan?.backend
            ?? this.activeRunSettings?.backend
            ?? this.getWhisperSettings().backend;
    }

    /**
     * Explain why a requested automatic background load is not scheduled.
     * Manual model preparation and foreground transcription remain available.
     */
    public getAutoWarmupSuppressionReason(): WhisperAutoWarmupSuppressionReason | null {
        if (Config.get('whisperAutoWarmup') === false) return null;
        const preset = normalizeWhisperModelPreset(Config.get('whisperModelPreset'));
        if (requiresManualModelPreparation(preset)) return 'manual-model-preparation';
        if (this.shouldForceWasm()) return 'force-wasm';
        if (!DeviceCapabilities.shouldWarmup) return 'device-capability';
        return null;
    }

    private getWhisperSettings(): WhisperSettings {
        const profile = DeviceCapabilities.profile;
        const memoryPressure = GpuScheduler.getMemoryPressure();
        const executionDevicePreference = normalizeWhisperExecutionDevice(
            Config.get('whisperExecutionDevice'),
        );
        const forceWasm = this.shouldForceWasm();

        let maxPendingChunks = 2;
        let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
        let workerUpdateIntervalMs = DEFAULT_WORKER_UPDATE_INTERVAL_MS;
        let preferLowPowerAdapter = false;
        let minWebgpuBufferBytes: number;

        if (profile.tier === 'limited') {
            maxPendingChunks = 2;
            pollIntervalMs = 325;
            workerUpdateIntervalMs = 260;
            // Mobile devices favour sustained efficiency. Desktop Intel Macs
            // should still request the discrete/high-performance GPU when one
            // is available.
            preferLowPowerAdapter = profile.isMobile;
        } else if (profile.tier === 'constrained') {
            maxPendingChunks = 2;
            pollIntervalMs = 450;
            workerUpdateIntervalMs = 320;
            preferLowPowerAdapter = true;
        }

        if (memoryPressure === 'high') {
            maxPendingChunks = Math.max(1, maxPendingChunks - 2);
            pollIntervalMs = Math.max(pollIntervalMs, 500);
            workerUpdateIntervalMs = Math.max(workerUpdateIntervalMs, 350);
        } else if (memoryPressure === 'medium' && profile.tier !== 'full') {
            maxPendingChunks = Math.max(2, maxPendingChunks - 1);
        }

        if (forceWasm) {
            // CPU/WASM path: keep queue shallow to avoid pegging low-spec machines.
            maxPendingChunks = Math.min(maxPendingChunks, profile.tier === 'full' ? 3 : 2);
            pollIntervalMs = Math.max(pollIntervalMs, 400);
            workerUpdateIntervalMs = Math.max(workerUpdateIntervalMs, 350);
            preferLowPowerAdapter = true;
        }
        maxPendingChunks = Math.min(DEFAULT_MAX_PENDING_CHUNKS, Math.max(1, maxPendingChunks));

        const configuredModel = String(Config.get('whisperModel') || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
        const preset = normalizeWhisperModelPreset(Config.get('whisperModelPreset'));
        const customModel = String(Config.get('whisperCustomModelId') || '').trim();
        const isExplicitPreset = preset !== 'auto' || customModel.length > 0;
        const requestedModel = customModel || resolveWhisperModelPreset(preset, configuredModel);

        // Resolve both choices before model loading. Auto may choose a
        // conservative tier from known capabilities; explicit presets remain
        // exact even on WASM and report a load error rather than being changed.
        const backend: WhisperSettings['backend'] = executionDevicePreference === 'webgpu'
            || executionDevicePreference === 'split'
            ? 'webgpu'
            : executionDevicePreference === 'wasm' || forceWasm || !profile.hasGpu
                ? 'wasm'
                : 'webgpu';
        const executionDevice: WhisperExecutionDevice = executionDevicePreference === 'auto'
            && backend === 'wasm'
            ? 'wasm'
            : executionDevicePreference;
        // Auto-only policy: CPU/constrained devices use Tiny, while Firefox's
        // unknown-memory M1-compatible WebGPU profile uses timestamped Base for
        // materially better Japanese recognition and exact word timing.
        // Explicit presets opt out.
        const firefoxMacCompatibility = isFirefoxMacWhisperCompatibilityProfile(profile);
        // Measured adapter behaviour, not a user-agent guess.
        //
        // The decisive signal is GPU->CPU readback latency. Whisper's decoder
        // KV-cache shape arithmetic is int64, which WebGPU cannot express, so it
        // partitions to CPU and forces ~8 readbacks per generated token. Where
        // those readbacks are timer-polled (~100 ms each, Mozilla bug 1870699)
        // that is ~0.8 s of pure latency per token and dominates everything
        // else — measured at 95% of total wall-clock. Such adapters need the
        // conservative tier even though their raw compute is fine. Missing
        // subgroups is a secondary signal for slower matmul kernels.
        //
        // Adapters that are fast on both counts must NOT be downgraded just
        // because another browser is slow.
        const computeProfile = getWebGpuComputeProfile();
        const hasFastGpuCompute = computeProfile !== null
            && computeProfile.subgroups
            && !computeProfile.slowReadback;
        const knownSlowGpuCompute = computeProfile !== null
            && (computeProfile.slowReadback || !computeProfile.subgroups);

        const model = isExplicitPreset
            ? requestedModel
            : backend === 'wasm' || profile.tier === 'constrained'
                ? TINY_MODEL
                : hasFastGpuCompute
                    // Proven-fast compute: honour the configured/default model.
                    ? requestedModel
                    : knownSlowGpuCompute || firefoxMacCompatibility
                        // Either measured slow, or an unknown-memory Firefox/mac
                        // profile probed before the adapter resolved.
                        ? profile.tier === 'full' ? M1_AUTO_MODEL : TINY_MODEL
                        : requestedModel;
        minWebgpuBufferBytes = getWhisperMinWebGpuBufferBytes(model);
        const configuredLanguage = String(Config.get('whisperLanguage') || 'auto');
        let currentWork: WhisperWorkLanguageContext;
        try {
            currentWork = this.bridge.currentWork;
        } catch {
            currentWork = undefined;
        }
        const language = resolveWhisperLanguage(configuredLanguage, currentWork);
        const configuredTask = String(Config.get('whisperTask') || 'transcribe').toLowerCase();
        const subtask = configuredTask === 'translate' ? 'translate' : 'transcribe';
        const encoderDtype = normalizeWhisperDtype(Config.get('whisperEncoderDtype'));
        const decoderDtype = normalizeWhisperDtype(Config.get('whisperDecoderDtype'));
        const noRepeatNgramSize = normalizeNoRepeatNgramSize(
            Config.get('whisperNoRepeatNgramSize'),
        );
        const repetitionPenalty = normalizeRepetitionPenalty(
            Config.get('whisperRepetitionPenalty'),
        );
        // ASMR speech routinely sits close to the noise floor and can be
        // separated by long pauses. Legacy whisperVadMode is intentionally
        // ignored: every captured window reaches the model.
        const configuredChunkValue = Config.get('whisperLiveChunkSec');
        const configuredChunkLength = Number(configuredChunkValue);
        let chunkLengthS = Number.isFinite(configuredChunkLength) && configuredChunkLength > 0
            ? Math.max(8, Math.min(29, configuredChunkLength))
            : 29;
        const configuredOverlapValue = Config.get('whisperLiveOverlapSec');
        const configuredOverlap = Number(configuredOverlapValue);
        const maxOverlap = Math.max(0, Math.min(8, chunkLengthS / 3));
        const hasConfiguredOverlap = typeof configuredOverlapValue === 'number';
        const strideLengthS = hasConfiguredOverlap && Number.isFinite(configuredOverlap)
            ? Math.max(0, Math.min(maxOverlap, configuredOverlap))
            : Math.min(5, maxOverlap);
        const catchUpChunkLengthS = chunkLengthS;
        const catchUpStrideLengthS = strideLengthS;
        // Whisper pads short inputs to its fixed 30-second encoder window.
        // Short foreground chunks therefore repeat nearly the same encoder
        // cost while advancing less audio and losing Japanese context. The
        // user-selected context is authoritative for the whole run.
        const adaptiveCatchUp = false;
        const autoWarmupConfigured = Config.get('whisperAutoWarmup') !== false;
        const cacheTranscripts = Config.get('whisperCacheTranscripts') !== false;
        const idleUnloadMs = DeviceCapabilities.budget.whisperIdleMs;

        return {
            preset,
            model,
            backend,
            subtask,
            language,
            multilingual: true,
            chunkLengthS,
            strideLengthS,
            adaptiveCatchUp,
            catchUpChunkLengthS,
            catchUpStrideLengthS,
            cacheTranscripts,
            autoWarmup: autoWarmupConfigured
                && DeviceCapabilities.shouldWarmup
                && !forceWasm
                && !requiresManualModelPreparation(preset),
            maxPendingChunks,
            pollIntervalMs,
            workerUpdateIntervalMs,
            idleUnloadMs,
            forceWasm,
            preferLowPowerAdapter,
            minWebgpuBufferBytes,
            executionDevice,
            encoderDtype,
            decoderDtype,
            noRepeatNgramSize,
            repetitionPenalty,
        };
    }

    // ------------------------------------------------------------------------
    // UI state / status helpers
    // ------------------------------------------------------------------------

    private setButtonsActive(active: boolean): void {
        document.querySelectorAll('.asmr-whisper-btn').forEach(el => {
            if (active) {
                el.classList.add('learner-btn-active');
                el.setAttribute('data-active', 'true');
            } else {
                el.classList.remove('learner-btn-active');
                el.removeAttribute('data-active');
            }
        });
    }

    private getThroughputLabel(): string {
        if (this.throughputRatio === null) return I18n.t('whisperThroughputMeasuring');
        return I18n.format('whisperThroughputValue', {
            speed: Math.max(0.1, this.throughputRatio).toFixed(1),
        });
    }

    private updateTranscribingProgress(): void {
        const now = Date.now();
        if (now - this.lastTranscribeProgressAt < 400) return;
        this.lastTranscribeProgressAt = now;

        const audioClock = readWhisperAudioClock(this.audio || getAudioElement());
        const settings = this.getExecutionSettings();
        const progress = buildWhisperRuntimeProgress({
            model: displayModelName(settings.model),
            backend: resolveProgressBackend(settings.backend, this.loadedPlan),
            chunkLengthSeconds: settings.chunkLengthS,
            timingLabel: getWhisperTimingLabel(this.timingQuality),
            timingQuality: this.timingQuality,
            pendingChunks: this.pendingChunks,
            playbackSeconds: audioClock.playbackSeconds,
            knownDuration: audioClock.knownDuration,
            pcmDuration: this.pcmDuration,
            progressOrigin: this.runtimeProgressOrigin,
            processedRanges: this.processedRanges,
            unavailableRanges: this.unavailableRanges,
            throughputLabel: this.getThroughputLabel(),
        });
        this.dispatchProgress(
            I18n.format(progress.messageKey, progress.messageValues),
            progress.percent,
            'transcribing',
            progress.state,
        );
    }

    private normalizeModelProgress(message: WorkerProgressMessage): number {
        const loaded = typeof message.loaded === 'number' ? message.loaded : NaN;
        const total = typeof message.total === 'number' ? message.total : NaN;
        let progress = typeof message.progress === 'number' ? message.progress : NaN;

        // Byte counts disambiguate fractional percentages below 1% from
        // normalized values in the range 0..1.
        if (Number.isFinite(loaded) && Number.isFinite(total) && total > 0) {
            progress = (loaded / total) * 100;
        } else if (Number.isFinite(progress) && progress > 0 && progress <= 1) {
            progress *= 100;
        }

        if (!Number.isFinite(progress)) {
            return 0;
        }

        return Math.round(Math.max(0, Math.min(100, progress)));
    }

    private dispatchProgress(
        message: string,
        percent: number,
        phase: WhisperProgressPhase,
        runtime: Partial<WhisperState> = {},
    ): void {
        const progress = buildWhisperProgressDispatch({
            message,
            loadingFallback: I18n.t('whisperLoading'),
            transcribingFallback: I18n.t('whisperTranscribing'),
            percent,
            phase,
            runtime,
            transcribing: this.transcribing,
            currentStage: AppStore.state.whisper.stage,
        });
        EventBus.emit('whisper:progress', {
            percent: Math.round(percent),
            message: progress.displayMessage,
            stage: progress.stage,
            processedSeconds: progress.state.processedSeconds,
            processedThroughSeconds: progress.state.processedThroughSeconds,
            skippedSeconds: progress.state.skippedSeconds,
            totalSeconds: progress.state.totalSeconds,
            playbackSeconds: progress.state.playbackSeconds,
            backlogSeconds: progress.state.backlogSeconds,
            pendingChunks: progress.state.pendingChunks,
            model: progress.state.model || undefined,
            backend: progress.state.backend || undefined,
            timingQuality: progress.state.timingQuality,
        });
        AppStore.setWhisperState(progress.state);
        if (!this.transcribing) return;

        const listenerKey = resolveWhisperListenerStatusKey(progress.stage);
        if (!listenerKey) {
            this.clearStatus();
            return;
        }
        const status = this.escapeHtml(I18n.t(listenerKey));
        this.showStatus(`<span class="whisper-loading-indicator">${status}</span>`);
    }

    private dispatchError(message: string): void {
        const displayMessage = I18n.format('whisperError', { message });
        EventBus.emit('whisper:error', { message });
        AppStore.setWhisperState({
            isTranscribing: false,
            isLoadingModel: false,
            progress: 0,
            progressMessage: displayMessage,
            stage: 'error',
            pendingChunks: 0,
        });
        if (!this.enabled) return;
        this.showStatus(`<span class="whisper-error-indicator" aria-label="${this.escapeHtml(displayMessage)}">${this.escapeHtml(displayMessage)}</span>`);

        if (this.errorDismissTimer) clearTimeout(this.errorDismissTimer);
        this.errorDismissTimer = window.setTimeout(() => {
            this.clearStatus();
            this.errorDismissTimer = null;
        }, 5000);
    }

    private reserveStatusSlot(): void {
        if (!this.enabled) return;
        if (this.hasDedicatedStatusSurface()) {
            this.clearStatus();
            return;
        }
        // Reserve only inside the expanded player. Reserving against the global
        // footer would leave a permanent blank 72px strip on unrelated routes.
        const mount = document.querySelector('.audio-player');
        if (!mount) return;

        // Preserve an active message if the host re-render detached the old
        // node while a model was loading.
        const previousHtml = this.statusEl?.innerHTML || '';
        const wasVisible = !!previousHtml && this.statusEl?.style.visibility !== 'hidden';
        this.ensureStatusEl();
        if (wasVisible) this.showStatus(previousHtml);
        else this.clearStatus();
    }

    private ensureStatusEl(): HTMLElement {
        if (!this.statusEl || !this.statusEl.isConnected) {
            document.querySelectorAll('.asmr-whisper-status-host').forEach((el) => {
                el.classList.remove('asmr-whisper-status-host');
            });
            this.statusEl = document.createElement('div');
            this.statusEl.className = 'whisper-status';
            this.statusEl.setAttribute('aria-label', I18n.t('whisperStatus') || 'Transcription status');
            this.statusEl.setAttribute('role', 'status');
        }

        const status = this.statusEl;
        const player = document.querySelector('.audio-player');
        const albumArt = player?.querySelector('.albumart');
        if (albumArt) {
            // Overlay the transient model status on the cover. This removes the
            // status from document flow, so neither initial insertion nor later
            // show/hide transitions move the player content.
            const alreadyOverlaid = status.parentElement === albumArt
                && status.classList.contains('whisper-status--overlay')
                && !status.classList.contains('whisper-status--inline')
                && albumArt.classList.contains('asmr-whisper-status-host');
            if (!alreadyOverlaid) {
                document.querySelectorAll('.asmr-whisper-status-host').forEach((el) => {
                    el.classList.remove('asmr-whisper-status-host');
                });
                status.classList.remove('whisper-status--inline');
                status.classList.add('whisper-status--overlay');
                albumArt.classList.add('asmr-whisper-status-host');
                albumArt.appendChild(status);
            }
        } else if (player) {
            const alreadyInline = status.parentElement === player
                && status.classList.contains('whisper-status--inline')
                && !status.classList.contains('whisper-status--overlay');
            if (!alreadyInline) {
                document.querySelectorAll('.asmr-whisper-status-host').forEach((el) => {
                    el.classList.remove('asmr-whisper-status-host');
                });
                status.classList.remove('whisper-status--overlay');
                status.classList.add('whisper-status--inline');
                player.prepend(status);
            }
        } else {
            const bar = document.querySelector('.player-bar-container, .player-bar, .q-footer');
            if (bar && status.parentElement !== bar.parentElement) {
                document.querySelectorAll('.asmr-whisper-status-host').forEach((el) => {
                    el.classList.remove('asmr-whisper-status-host');
                });
                status.classList.remove('whisper-status--overlay');
                status.classList.add('whisper-status--inline');
                bar.insertAdjacentElement('beforebegin', status);
            }
        }

        return status;
    }

    private hasDedicatedStatusSurface(): boolean {
        return document.getElementById('asmr-learner-subs-root')?.isConnected === true
            || document.querySelector('.audio-player.asmr-player-fullscreen') !== null;
    }

    private showStatus(html: string): void {
        if (this.hasDedicatedStatusSurface()) {
            this.clearStatus();
            return;
        }
        const el = this.ensureStatusEl();
        if (el.innerHTML === html) return;
        el.innerHTML = html;
        el.title = el.textContent?.trim() || '';
        el.style.display = '';
        el.style.visibility = 'visible';
    }

    private clearStatus(): void {
        if (this.statusEl) {
            // Inline fallback keeps its reserved slot; the normal cover overlay
            // has no layout footprint and can be removed from paint entirely.
            this.statusEl.style.display = this.statusEl.classList.contains('whisper-status--overlay') ? 'none' : '';
            this.statusEl.style.visibility = 'hidden';
            this.statusEl.innerHTML = '';
            this.statusEl.removeAttribute('title');
        }
    }

    private escapeHtml(text: string): string {
        const div = document.createElement('div');
        div.textContent = text;
        return div.innerHTML;
    }

    private computeRms(buffer: Float32Array): number {
        let sum = 0;
        for (let i = 0; i < buffer.length; i++) {
            const v = buffer[i];
            sum += v * v;
        }
        return Math.sqrt(sum / buffer.length);
    }
}
