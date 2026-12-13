<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import SettingsToggle from './SettingsToggle.vue';
import SettingsInput from './SettingsInput.vue';
import SettingsSelect from './SettingsSelect.vue';
import SettingsRangeSelect from './SettingsRangeSelect.vue';
import SettingsHotkeyInput from './SettingsHotkeyInput.vue';
import SettingsNumberInput from './SettingsNumberInput.vue';
import SettingsValidatedInput, { isHuggingFaceModelId } from './SettingsValidatedInput.vue';
import { useI18n } from '../../composables/useI18n';
import { useConfig } from '../../composables/useConfig';
import { useEventBus } from '../../composables/useEventBus';
import { AppStore } from '../../store/AppStore';
import { StorageManager } from '../../infrastructure/StorageManager';
import { TranslationService } from '../../services/TranslationService';
import { CacheKeys, SharedCache } from '../../core/Cache';
import { Logger } from '../../core/Utils';
import { gmRequest } from '../../infrastructure/HttpClient';
import { Whisper } from '../Whisper';
import { buildEmergencyExport, runEmergencyExport, type ExportFormat } from '../EmergencyExport';
import {
    DriveBackupUploadError,
    preloadGoogleDriveIdentity,
    requestGoogleDriveAccessToken,
    uploadDriveBackupFile,
    uploadEmergencyExportToDrive,
} from '../GoogleDriveBackup';
import { DeviceCapabilities } from '../../core/DeviceCapabilities';
import type { ConfigKey } from '../../types';
// @ts-ignore – Vite ?raw import
import PROXY_WORKER_CODE from '../../../dlsite-proxy-worker.js?raw';

const isIPhone = DeviceCapabilities.isIPhone;

const { t, format } = useI18n();
const { on } = useEventBus();

// Reactive config values for controlling section visibility
const enableVectorSearch = useConfig('enableVectorSearch');
const enableWhisper = useConfig('enableWhisper');
const enablePlayerTranslator = useConfig('enablePlayerTranslator');
const autoProgress = useConfig('autoProgress');
const playlistAutoProgress = useConfig('playlistAutoProgress');
const enableStoreBackup = useConfig('enableStoreBackup');
const enableJpdb = useConfig('enableJpdb');

const sectionVisibility = computed(() => ({
    magic: enableVectorSearch.value,
    whisper: enableWhisper.value,
    translation: enablePlayerTranslator.value,
    jpdb: enableJpdb.value,
    autoprogress: autoProgress.value || playlistAutoProgress.value,
    storage: enableStoreBackup.value,
}));

interface FeatureToggleItem {
    key: ConfigKey;
    labelKey: string;
    sublabelKey: string;
    icon: string;
    hideOnIPhone?: boolean;
}

const featureToggleItems: FeatureToggleItem[] = [
    { key: 'enablePlaylistDiscovery', labelKey: 'enablePlaylistDiscovery', sublabelKey: 'enablePlaylistDiscoverySub', icon: 'manage_search' },
    { key: 'enableContinueListening', labelKey: 'enableContinueListening', sublabelKey: 'enableContinueListeningSub', icon: 'headset' },
    { key: 'enableVisitCounter', labelKey: 'enableVisitCounter', sublabelKey: 'enableVisitCounterSub', icon: 'visibility' },
    { key: 'enableLearnerMode', labelKey: 'enableLearnerMode', sublabelKey: 'enableLearnerModeSub', icon: 'school' },
    { key: 'enableJpdb', labelKey: 'enableJpdb', sublabelKey: 'enableJpdbSub', icon: 'menu_book' },
    { key: 'learnerBlur', labelKey: 'learnerBlurLabel', sublabelKey: 'learnerBlurSub', icon: 'blur_on' },
    { key: 'karaokeMode', labelKey: 'karaokeMode', sublabelKey: 'karaokeModeSub', icon: 'music_note' },
    { key: 'segmentMode', labelKey: 'segmentMode', sublabelKey: 'segmentModeSub', icon: 'segment' },
    { key: 'enableAdvancedSearch', labelKey: 'enableAdvancedSearch', sublabelKey: 'enableAdvancedSearchSub', icon: 'search' },
    { key: 'enableWorkMetadata', labelKey: 'enableWorkMetadata', sublabelKey: 'enableWorkMetadataSub', icon: 'info' },
    { key: 'enablePlayerTranslator', labelKey: 'enablePlayerTranslator', sublabelKey: 'enablePlayerTranslatorSub', icon: 'translate' },
    { key: 'enableSupportButton', labelKey: 'enableSupportButton', sublabelKey: 'enableSupportButtonSub', icon: 'favorite' },
    { key: 'enableWorkTreeManager', labelKey: 'enableWorkTreeManager', sublabelKey: 'enableWorkTreeManagerSub', icon: 'folder' },
    { key: 'enableTagFilters', labelKey: 'enableTagFilters', sublabelKey: 'enableTagFiltersSub', icon: 'label_off' },
    { key: 'enableVectorSearch', labelKey: 'enableVectorSearch', sublabelKey: 'enableVectorSearchSub', icon: 'saved_search', hideOnIPhone: true },
    { key: 'enableWhisper', labelKey: 'enableWhisper', sublabelKey: 'enableWhisperSub', icon: 'record_voice_over', hideOnIPhone: true },
    { key: 'enableFavicon', labelKey: 'enableFavicon', sublabelKey: 'enableFaviconSub', icon: 'image' },
    { key: 'enableMediaSession', labelKey: 'enableMediaSession', sublabelKey: 'enableMediaSessionSub', icon: 'play_circle' },
    { key: 'enablePlayerFullscreen', labelKey: 'enablePlayerFullscreen', sublabelKey: 'enablePlayerFullscreenSub', icon: 'fullscreen' },
    { key: 'enablePlayerGallery', labelKey: 'enablePlayerGallery', sublabelKey: 'enablePlayerGallerySub', icon: 'collections' },
    { key: 'enableMenuIconFixer', labelKey: 'enableMenuIconFixer', sublabelKey: 'enableMenuIconFixerSub', icon: 'build' },
    { key: 'enableStoreBackup', labelKey: 'enableStoreBackup', sublabelKey: 'enableStoreBackupSub', icon: 'save' },
    { key: 'enableHVDBLink', labelKey: 'enableHVDBLink', sublabelKey: 'enableHVDBLinkSub', icon: 'link' },
    { key: 'enableInterfaceTranslator', labelKey: 'enableInterfaceTranslator', sublabelKey: 'enableInterfaceTranslatorSub', icon: 'language' },
    { key: 'enablePageTitleManager', labelKey: 'enablePageTitleManager', sublabelKey: 'enablePageTitleManagerSub', icon: 'title' },
    { key: 'enableKeyboardManager', labelKey: 'enableKeyboardManager', sublabelKey: 'enableKeyboardManagerSub', icon: 'keyboard' },
    { key: 'enableRouteStateSync', labelKey: 'enableRouteStateSync', sublabelKey: 'enableRouteStateSyncSub', icon: 'sync' },
    { key: 'enableMediaViewer', labelKey: 'enableMediaViewer', sublabelKey: 'enableMediaViewerSub', icon: 'photo_library' },
    { key: 'enableWorkTreeCopy', labelKey: 'enableWorkTreeCopy', sublabelKey: 'enableWorkTreeCopySub', icon: 'content_copy' },
    { key: 'enableCommentSection', labelKey: 'enableCommentSection', sublabelKey: 'enableCommentSectionSub', icon: 'comment' },
    { key: 'enableInfiniteScroll', labelKey: 'enableInfiniteScroll', sublabelKey: 'enableInfiniteScrollSub', icon: 'autorenew' },
    { key: 'enableJoiTool', labelKey: 'enableJoiTool', sublabelKey: 'enableJoiToolSub', icon: 'casino' },
    { key: 'alwaysShowJoi', labelKey: 'alwaysShowJoi', sublabelKey: 'alwaysShowJoiSub', icon: 'casino' },
    { key: 'enableVisualizer', labelKey: 'enableVisualizer', sublabelKey: 'enableVisualizerSub', icon: 'graphic_eq' },
    { key: 'alwaysShowVisualizer', labelKey: 'alwaysShowVisualizer', sublabelKey: 'alwaysShowVisualizerSub', icon: 'graphic_eq' },
    { key: 'galleryAutoSlideshow', labelKey: 'galleryAutoSlideshow', sublabelKey: 'galleryAutoSlideshowSub', icon: 'slideshow' },
];

// ============================================================================
// Whisper status
// ============================================================================

// The effective/requested model tracks the preset selector, force-WASM, and
// device capabilities so download/status/cache-key display stay accurate.
function resolveEffectiveWhisperModel(): string {
    try {
        return Whisper.getInstance().getEffectiveModelId();
    } catch (e) {
        Logger.warn('[SettingsPanel] Failed to resolve effective Whisper model:', e);
        return AppStore.getConfig('whisperModel');
    }
}

function resolveEffectiveWhisperBackend(): 'webgpu' | 'wasm' {
    try {
        return Whisper.getInstance().getEffectiveBackend();
    } catch (e) {
        Logger.warn('[SettingsPanel] Failed to resolve effective Whisper backend:', e);
        return AppStore.getConfig('forceWhisperWasm') === true ? 'wasm' : 'webgpu';
    }
}

const whisperEffectiveModel = ref(resolveEffectiveWhisperModel());
const whisperEffectiveBackend = ref<'webgpu' | 'wasm'>(resolveEffectiveWhisperBackend());
function refreshEffectiveWhisperModel() {
    whisperEffectiveModel.value = resolveEffectiveWhisperModel();
    whisperEffectiveBackend.value = resolveEffectiveWhisperBackend();
}

const whisperModelPreset = useConfig('whisperModelPreset');
const whisperAutoWarmup = useConfig('whisperAutoWarmup');

const whisperPresetOptions = computed(() => [
    { value: 'auto', label: t('whisperPresetAuto') },
    { value: 'tiny', label: t('whisperPresetTiny') },
    { value: 'base', label: t('whisperPresetBase') },
    { value: 'small', label: t('whisperPresetSmall') },
    { value: 'medium', label: t('whisperPresetMedium') },
    { value: 'large-v3-turbo', label: t('whisperPresetLargeTurbo') },
]);

const whisperPresetHint = computed(() => {
    if (whisperModelPreset.value === 'tiny') return t('whisperPresetTinyWarning');
    if (whisperModelPreset.value === 'medium') return t('whisperPresetMediumWarning');
    if (whisperModelPreset.value === 'large-v3-turbo') return t('whisperPresetLargeTurboWarning');
    return '';
});

function resolveAutoWarmupSuppressionReason() {
    try {
        return Whisper.getInstance().getAutoWarmupSuppressionReason();
    } catch (e) {
        Logger.warn('[SettingsPanel] Failed to resolve Whisper auto-warmup policy:', e);
        return null;
    }
}

const whisperAutoWarmupSublabel = computed(() => {
    // Re-evaluate when the effective backend changes, even though the policy
    // method owns the capability details.
    void whisperEffectiveBackend.value;
    if (!whisperAutoWarmup.value) return t('whisperAutoWarmupSub');
    const suppression = resolveAutoWarmupSuppressionReason();
    if (suppression === 'manual-model-preparation') return t('whisperAutoWarmupSuppressedManualModel');
    if (suppression === 'force-wasm') return t('whisperAutoWarmupSuppressedWasm');
    if (suppression === 'device-capability') return t('whisperAutoWarmupSuppressedDevice');
    return t('whisperAutoWarmupSub');
});

const whisperLanguageOptions = computed(() => [
    { value: 'auto', label: t('whisperLanguageAuto') },
    { value: 'ja', label: t('whisperLanguageJapanese') },
    { value: 'zh', label: t('whisperLanguageChinese') },
    { value: 'en', label: t('whisperLanguageEnglish') },
    { value: 'detect', label: t('whisperLanguageDetect') },
]);

const whisperContextOptions = computed(() => [
    { value: 8, label: t('whisperContextQuick') },
    { value: 15, label: t('whisperContextBalanced') },
    { value: 22, label: t('whisperContextLong') },
    { value: 29, label: t('whisperContextMaximum') },
]);

const whisperOverlapOptions = computed(() => [
    { value: 0, label: t('whisperOverlapNone') },
    { value: 2, label: t('whisperOverlapLight') },
    { value: 5, label: t('whisperOverlapAsmr') },
]);

// ---------------------------------------------------------------------------
// Whisper advanced disclosure
//
// Collapsed on every open, deliberately not persisted: an ordinary user who
// once expanded it out of curiosity should not find raw dtype selectors waiting
// for them next time. The values inside are persisted; only the disclosure is
// transient.
// ---------------------------------------------------------------------------
const whisperAdvancedOpen = ref(false);

/** Config keys the Reset button restores. Also the section's contract. */
const WHISPER_ADVANCED_KEYS: readonly ConfigKey[] = [
    'whisperCustomModelId',
    'whisperEncoderDtype',
    'whisperDecoderDtype',
    'whisperExecutionDevice',
    'whisperLiveChunkSec',
    'whisperLiveOverlapSec',
    'whisperNoRepeatNgramSize',
    'whisperRepetitionPenalty',
    'whisperTask',
];

const WHISPER_ADVANCED_CHUNK_MIN = 8;
const WHISPER_ADVANCED_CHUNK_MAX = 29;
const WHISPER_ADVANCED_OVERLAP_MIN = 0;
const WHISPER_ADVANCED_OVERLAP_MAX = 15;
const WHISPER_NGRAM_MIN = 0;
const WHISPER_NGRAM_MAX = 10;
const WHISPER_PENALTY_MIN = 1;
const WHISPER_PENALTY_MAX = 2;

const whisperCustomModelId = useConfig('whisperCustomModelId');
const whisperEncoderDtype = useConfig('whisperEncoderDtype');
const whisperDecoderDtype = useConfig('whisperDecoderDtype');
const whisperExecutionDevice = useConfig('whisperExecutionDevice');
const whisperLiveChunkSec = useConfig('whisperLiveChunkSec');
const whisperLiveOverlapSec = useConfig('whisperLiveOverlapSec');
const whisperNoRepeatNgramSize = useConfig('whisperNoRepeatNgramSize');
const whisperRepetitionPenalty = useConfig('whisperRepetitionPenalty');
const whisperTask = useConfig('whisperTask');
const forceWhisperWasm = useConfig('forceWhisperWasm');

// Precision and device identifiers are the runtime's own vocabulary. They are
// spelled the same in every UI language, so only "auto" carries a translation.
const WHISPER_DTYPE_VALUES = ['auto', 'fp32', 'fp16', 'q8', 'q4', 'q4f16', 'int8'] as const;

const whisperDtypeOptions = computed(() => WHISPER_DTYPE_VALUES.map(value => ({
    value,
    label: value === 'auto' ? t('whisperDtypeAuto') : value,
})));

const whisperDeviceOptions = computed(() => [
    { value: 'auto', label: t('whisperDeviceAuto') },
    { value: 'webgpu', label: t('whisperDeviceWebgpu') },
    { value: 'wasm', label: t('whisperDeviceWasm') },
    { value: 'split', label: t('whisperDeviceSplit') },
]);

const whisperTaskOptions = computed(() => [
    { value: 'transcribe', label: t('whisperTaskTranscribe') },
    { value: 'translate', label: t('whisperTaskTranslate') },
]);

/** Surfaced on whichever dtype select is actually set to fp16. */
const whisperEncoderDtypeHint = computed(
    () => whisperEncoderDtype.value === 'fp16' ? t('whisperDtypeFp16Hint') : '',
);
const whisperDecoderDtypeHint = computed(
    () => whisperDecoderDtype.value === 'fp16' ? t('whisperDtypeFp16Hint') : '',
);

const whisperExecutionDeviceHint = computed(() => {
    // Two controls can express "use the CPU". Rather than let one quietly win,
    // name the precedence wherever the two disagree.
    if (whisperExecutionDevice.value !== 'auto' && forceWhisperWasm.value === true) {
        return t('whisperExecutionDeviceConflict');
    }
    if (whisperExecutionDevice.value === 'split') return t('whisperDeviceSplitHint');
    return '';
});

const whisperExecutionDeviceHintColor = computed(
    () => whisperExecutionDevice.value !== 'auto' && forceWhisperWasm.value === true
        ? 'var(--asmr-settings-warning)'
        : '',
);

/**
 * An overlap at or above the window length leaves a pass with no new audio.
 * Both values are legal on their own, so this is reported rather than prevented.
 */
const whisperOverlapConflictHint = computed(
    () => Number(whisperLiveOverlapSec.value) >= Number(whisperLiveChunkSec.value)
        ? t('whisperOverlapExceedsWindow')
        : '',
);

const whisperNgramHint = computed(
    () => Number(whisperNoRepeatNgramSize.value) === 0 ? t('whisperAntiRepetitionDisabled') : '',
);
const whisperPenaltyHint = computed(
    () => Number(whisperRepetitionPenalty.value) <= 1 ? t('whisperAntiRepetitionDisabled') : '',
);

function whisperNumberInvalidText(min: number, max: number): string {
    return format('whisperAdvancedNumberInvalid', { min, max });
}

const whisperAdvancedResetClicked = ref(false);

/** True while every key this section owns still holds its shipped default. */
const whisperAdvancedAtDefaults = computed(() => {
    const current: Record<string, unknown> = {
        whisperCustomModelId: whisperCustomModelId.value,
        whisperEncoderDtype: whisperEncoderDtype.value,
        whisperDecoderDtype: whisperDecoderDtype.value,
        whisperExecutionDevice: whisperExecutionDevice.value,
        whisperLiveChunkSec: whisperLiveChunkSec.value,
        whisperLiveOverlapSec: whisperLiveOverlapSec.value,
        whisperNoRepeatNgramSize: whisperNoRepeatNgramSize.value,
        whisperRepetitionPenalty: whisperRepetitionPenalty.value,
        whisperTask: whisperTask.value,
    };
    return WHISPER_ADVANCED_KEYS.every(key => current[key] === AppStore.getConfigDefault(key));
});

// Derived rather than latched: the confirmation is only true while the section
// really is at defaults, so the first edit after a reset retires it by itself.
const whisperAdvancedResetNotice = computed(
    () => whisperAdvancedResetClicked.value && whisperAdvancedAtDefaults.value
        ? t('whisperAdvancedResetDone')
        : '',
);

function resetWhisperAdvanced(): void {
    for (const key of WHISPER_ADVANCED_KEYS) {
        AppStore.setConfig(key, AppStore.getConfigDefault(key));
    }
    whisperAdvancedResetClicked.value = true;
}

const learnerSubtitleModeOptions = computed(() => [
    { value: 'auto', label: t('learnerSubtitleModeAuto') },
    { value: 'jp-en', label: t('learnerSubtitleModeJpEn') },
    { value: 'jp-zh', label: t('learnerSubtitleModeJpZh') },
    { value: 'custom', label: t('learnerSubtitleModeCustom') },
]);

const whisperDownloadStatus = ref({
    isLoading: false,
    progress: 0,
    message: '',
});

function resetWhisperDownloadStatus() {
    whisperDownloadStatus.value = {
        isLoading: false,
        progress: 0,
        message: '',
    };
}

const whisperModelStatusText = ref(t('whisperReady'));
const whisperModelStatusColor = ref('');

function computeWhisperUiState() {
    const status = whisperDownloadStatus.value;
    const whisperState = AppStore.state.whisper;
    const cachedReady = SharedCache.get<boolean>(
        CacheKeys.whisperModelReady(whisperEffectiveModel.value, whisperEffectiveBackend.value),
    ) === true;
    const progress = status.isLoading ? status.progress : whisperState.progress;
    const message = (status.message || whisperState.progressMessage || '').trim();
    const isLoading = whisperState.isLoadingModel || (status.isLoading && progress < 100);
    const isTranscribing = whisperState.isTranscribing;
    const isReady = !isLoading && (whisperState.progress === 100 || progress === 100 || cachedReady);
    const isError = !isLoading && !isTranscribing && !isReady && !!message && whisperState.progress === 0;

    return {
        progress,
        message,
        isLoading,
        isTranscribing,
        isReady,
        isError,
    };
}

const whisperDownloadLabel = computed(() => {
    const ui = computeWhisperUiState();

    if (ui.isLoading) {
        const capped = Math.min(99, Math.max(0, ui.progress || 0));
        const baseMessage = t('downloadWhisperModelLoading');
        const modelLabel = whisperEffectiveModel.value.split('/').pop() || whisperEffectiveModel.value;
        const progressSuffix = capped > 0 ? ` (${Math.round(capped)}%)` : '';
        return `${baseMessage} - ${modelLabel}${progressSuffix}`;
    }
    if (ui.isReady) {
        return t('downloadWhisperModelReady') || 'Ready';
    }
    if (ui.isError) return format('downloadWhisperModelFailed', { message: ui.message || t('whisperUnknownError') });
    return t('downloadWhisperModelSub');
});

const whisperDownloadIcon = computed(() => {
    const ui = computeWhisperUiState();

    if (ui.isLoading) return 'hourglass_empty';
    if (ui.isReady) return 'check';
    if (ui.isError) return 'warning';
    return 'download';
});

const whisperDownloadDisabled = computed(() => {
    return computeWhisperUiState().isLoading;
});

const whisperDownloadLabelColor = computed(() => {
    return computeWhisperUiState().isError ? 'var(--asmr-settings-error)' : '';
});

function updateWhisperModelStatus() {
    const ui = computeWhisperUiState();
    if (ui.isLoading) {
        whisperModelStatusText.value = t('whisperLoading');
        whisperModelStatusColor.value = '';
    } else if (ui.isTranscribing) {
        whisperModelStatusText.value = t('whisperTranscribing');
        whisperModelStatusColor.value = '';
    } else if (ui.isReady) {
        whisperModelStatusText.value = t('whisperReady') || 'Ready';
        whisperModelStatusColor.value = '';
    } else if (ui.isError) {
        whisperModelStatusText.value = ui.message;
        whisperModelStatusColor.value = 'var(--asmr-settings-error)';
    } else if (whisperAutoWarmup.value && resolveAutoWarmupSuppressionReason()) {
        whisperModelStatusText.value = whisperAutoWarmupSublabel.value;
        whisperModelStatusColor.value = '';
    } else {
        whisperModelStatusText.value = t('whisperReady') || 'Ready';
        whisperModelStatusColor.value = '';
    }
}

function downloadWhisperModel() {
    whisperDownloadStatus.value = { isLoading: true, progress: 0, message: t('downloadWhisperModelSub') };
    updateWhisperModelStatus();
    try { Whisper.getInstance().warmupModel(true); }
    catch (e) { Logger.warn('[SettingsPanel] Failed to warmup Whisper model:', e); }
}

function clearTranslationCache() {
    if (!window.confirm(t('clearTranslationCacheConfirm'))) return;
    const count = TranslationService.clearCache();
    alert(format('clearTranslationCacheSuccess', { count }));
}

// ============================================================================
// External access permission
// ============================================================================

type ExternalAccessStatus = 'idle' | 'requesting' | 'granted' | 'failed';

const externalAccessStatus = ref<ExternalAccessStatus>('idle');
const externalAccessMessage = ref('');

const externalAccessIcon = computed(() => {
    if (externalAccessStatus.value === 'requesting') return 'hourglass_empty';
    if (externalAccessStatus.value === 'granted') return 'check';
    if (externalAccessStatus.value === 'failed') return 'warning';
    return 'public';
});

const externalAccessDisabled = computed(() => externalAccessStatus.value === 'requesting');
const externalAccessMessageColor = computed(() => externalAccessStatus.value === 'failed' ? 'var(--asmr-settings-error)' : '');

async function requestExternalPageAccess() {
    externalAccessStatus.value = 'requesting';
    externalAccessMessage.value = t('externalPageAccessRequesting');

    try {
        await gmRequest({
            method: 'GET',
            url: `https://example.com/?asmr_access_check=${Date.now()}`,
            timeout: 15000,
        });
        externalAccessStatus.value = 'granted';
        externalAccessMessage.value = t('externalPageAccessGranted');
    } catch (e) {
        externalAccessStatus.value = 'failed';
        externalAccessMessage.value = t('externalPageAccessFailed');
        Logger.warn('[SettingsPanel] External page access request failed:', e);
    }
}

// ============================================================================
// Storage actions
// ============================================================================

function backupSettings() {
    StorageManager.downloadBackup();
}

// ============================================================================
// Emergency playlist export
// ============================================================================

const emergencyExportBusy = ref(false);
const emergencyExportStatus = ref('');
const googleDriveClientId = useConfig('googleDriveClientId');
const googleDriveIdentityReady = ref(false);
let googleDriveIdentityLoading: Promise<void> | null = null;

function prepareGoogleDriveIdentity(): Promise<void> {
    if (googleDriveIdentityReady.value) return Promise.resolve();
    if (googleDriveIdentityLoading) return googleDriveIdentityLoading;
    googleDriveIdentityLoading = preloadGoogleDriveIdentity()
        .then(() => { googleDriveIdentityReady.value = true; })
        .finally(() => { googleDriveIdentityLoading = null; });
    return googleDriveIdentityLoading;
}

watch(googleDriveClientId, (value) => {
    if (String(value || '').trim()) void prepareGoogleDriveIdentity().catch(() => undefined);
}, { immediate: true });

function updateEmergencyProgress(p: { stage: 'own' | 'public' | 'done'; done: number; total: number; label: string }) {
    if (p.stage === 'done') return;
    const stageLabel = p.stage === 'own' ? t('emergencyExportStageOwn') : t('emergencyExportStagePublic');
    emergencyExportStatus.value = `${stageLabel} ${Math.min(p.done, p.total)}/${p.total} — ${p.label}`;
}

async function emergencyExport(fmt: ExportFormat) {
    if (emergencyExportBusy.value) return;
    emergencyExportBusy.value = true;
    emergencyExportStatus.value = t('emergencyExportRunning');
    try {
        const doc = await runEmergencyExport(fmt, updateEmergencyProgress);
        emergencyExportStatus.value = format('emergencyExportDone', {
            own: doc.ownPlaylists.length,
            public: doc.publicPlaylists.length,
        });
    } catch (error) {
        emergencyExportStatus.value = t('emergencyExportFailed');
        Logger.warn('[EmergencyExport] Export failed',
            error instanceof Error ? error.message : 'Unknown export error');
    } finally {
        emergencyExportBusy.value = false;
    }
}

async function emergencyDriveBackup() {
    if (emergencyExportBusy.value) return;
    const clientId = String(googleDriveClientId.value || '').trim();
    if (!clientId) {
        emergencyExportStatus.value = t('emergencyDriveUnavailable');
        return;
    }
    if (!googleDriveIdentityReady.value) {
        emergencyExportStatus.value = t('emergencyDriveAuthLoading');
        try {
            await prepareGoogleDriveIdentity();
            emergencyExportStatus.value = t('emergencyDriveAuthReady');
        } catch {
            emergencyExportStatus.value = t('emergencyDriveAuthFailed');
        }
        return;
    }
    emergencyExportBusy.value = true;
    emergencyExportStatus.value = t('emergencyDriveRunning');
    try {
        // GIS is already loaded, so requestAccessToken() opens its consent UI
        // synchronously from this click before the long export begins.
        const accessToken = await requestGoogleDriveAccessToken(clientId);
        const doc = await buildEmergencyExport(updateEmergencyProgress);
        const uploaded = await uploadEmergencyExportToDrive(doc, clientId, {
            getAccessToken: async () => accessToken,
            uploadFile: uploadDriveBackupFile,
        });
        emergencyExportStatus.value = format('emergencyDriveDone', {
            own: uploaded[0]?.name || '',
            public: uploaded[1]?.name || '',
        });
    } catch (error) {
        if (error instanceof DriveBackupUploadError && error.successful.length > 0) {
            emergencyExportStatus.value = format('emergencyDrivePartial', {
                uploaded: error.successful.map(result => result.name).join(', '),
                failed: error.failures.map(failure => failure.name).join(', '),
            });
        } else {
            emergencyExportStatus.value = t('emergencyDriveFailed');
        }
        Logger.warn('[EmergencyExport] Google Drive backup failed',
            error instanceof Error ? error.message : 'Unknown Google Drive error');
    } finally {
        emergencyExportBusy.value = false;
    }
}

async function restoreSettings() {
    if (await StorageManager.restoreBackup() > 0) window.location.reload();
}

async function factoryReset() {
    if (!window.confirm(t('factoryResetConfirm'))) return;
    if (!window.confirm(t('factoryResetConfirm2'))) return;
    await StorageManager.nuke();
}

// ============================================================================
// Event bus listeners
// ============================================================================

on('whisper:progress', (payload) => {
    if (payload?.stage === 'ready') {
        whisperDownloadStatus.value = { isLoading: false, progress: 100, message: '' };
        AppStore.setWhisperState({
            isTranscribing: AppStore.state.whisper.isTranscribing,
            isLoadingModel: false,
            progress: 100,
            progressMessage: '',
            currentTrackSrc: AppStore.state.whisper.currentTrackSrc,
        });
        updateWhisperModelStatus();
        return;
    }
    if (payload?.stage === 'transcribing') {
        // Clear stale loading message as soon as model enters transcribing state.
        whisperDownloadStatus.value = { isLoading: false, progress: 100, message: '' };
        updateWhisperModelStatus();
        return;
    }
    if (payload?.stage !== 'model') return;
    if (!AppStore.state.whisper.isLoadingModel) return;
    whisperDownloadStatus.value = {
        isLoading: true,
        progress: payload?.percent ?? 0,
        message: payload?.message || '',
    };
    updateWhisperModelStatus();
});

// Model and warmup policy changes both affect the effective status.
on('config:change', ({ key }) => {
    if (key === 'whisperModelPreset' || key === 'whisperModel'
        || key === 'forceWhisperWasm' || key === 'whisperAutoWarmup') {
        // This ref represents events for the previously effective runtime.
        // With auto-warmup disabled there may be no replacement progress event,
        // so invalidate it synchronously before resolving the new model.
        resetWhisperDownloadStatus();
        refreshEffectiveWhisperModel();
        updateWhisperModelStatus();
    }
});

on('whisper:error', (payload) => {
    whisperDownloadStatus.value = {
        isLoading: false,
        progress: 0,
        message: payload?.message || '',
    };
    updateWhisperModelStatus();
});

// ============================================================================
// Initialization
// ============================================================================

onMounted(() => {
    // Check if whisper model is cached
    refreshEffectiveWhisperModel();
    if (SharedCache.get<boolean>(
        CacheKeys.whisperModelReady(whisperEffectiveModel.value, whisperEffectiveBackend.value),
    )) {
        whisperDownloadStatus.value = { isLoading: false, progress: 100, message: '' };
    }
    updateWhisperModelStatus();
});

// ============================================================================
// Proxy setup guide
// ============================================================================

const proxyWorkerCode = PROXY_WORKER_CODE.trim();
const proxyCopied = ref(false);
let proxyCopyTimer: ReturnType<typeof setTimeout> | null = null;

async function copyProxyCode() {
    const copied = await copyText(proxyWorkerCode);
    if (!copied) return;

    proxyCopied.value = true;
    if (proxyCopyTimer) clearTimeout(proxyCopyTimer);
    proxyCopyTimer = setTimeout(() => { proxyCopied.value = false; }, 2000);
}

const DISCORD_USERNAME = 'henry281199';

async function copyDiscord() {
    await copyText(DISCORD_USERNAME);
}

onUnmounted(() => {
    if (proxyCopyTimer) {
        clearTimeout(proxyCopyTimer);
        proxyCopyTimer = null;
    }
});

async function copyText(text: string): Promise<boolean> {
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch (e) {
        Logger.warn('[SettingsPanel] Clipboard write failed, falling back to textarea copy:', e);
    }

    try {
        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.top = '-1000px';
        document.body.appendChild(textarea);
        textarea.select();
        const ok = document.execCommand('copy');
        textarea.remove();
        return ok;
    } catch (e) {
        Logger.warn('[SettingsPanel] Clipboard fallback failed:', e);
        return false;
    }
}

// ============================================================================
// Credits data
// ============================================================================

const GITHUB_URL = 'https://github.com/HRussellZFAC023/voiceworks-toolkit';

const credits = [
    // Platforms & Community
    { name: 'asmr.one', url: 'https://asmr.one', descKey: 'creditsAsmrOnline' },
    { name: 'Kikoeru', url: 'https://github.com/umonaca/kikoeru', descKey: 'creditsKikoeru' },
    { name: 'ASMR Collections', url: 'https://github.com/slashnephy/asmr-collections', descKey: 'creditsCollections' },
    { name: 'Subtitle Translator', url: 'https://greasyfork.org/ja/scripts/554143-asmr-one-subtitle-translator-to-english', descKey: 'creditsSubtitleTranslator' },
    { name: 'DLsite', url: 'https://www.dlsite.com', descKey: 'creditsDLsite' },
    { name: 'Yuro', url: 'https://github.com/Jeongcc/yuro', descKey: 'creditsYuro' },
    { name: 'Tampermonkey', url: 'https://www.tampermonkey.net', descKey: 'creditsTampermonkey' },
    // AI & ML Models
    { name: 'OpenAI Whisper', url: 'https://github.com/openai/whisper', descKey: 'creditsWhisper' },
    { name: 'Xenova / onnx-community', url: 'https://huggingface.co/onnx-community', descKey: 'creditsXenova' },
    { name: 'Jina AI', url: 'https://jina.ai', descKey: 'creditsJina' },
    { name: 'Google Translate', url: 'https://translate.google.com', descKey: 'creditsGoogleTranslate' },
    { name: 'jpdb.io', url: 'https://jpdb.io', descKey: 'jpdbCredits' },
    { name: 'anki-jpdb.reader', url: 'https://github.com/Kagu-chan/anki-jpdb.reader', descKey: 'jpdbCreditsReader' },
    // Libraries & Frameworks
    { name: 'Transformers.js', url: 'https://huggingface.co/docs/transformers.js', descKey: 'creditsTransformers' },
    { name: 'ONNX Runtime', url: 'https://onnxruntime.ai', descKey: 'creditsONNXRuntime' },
    { name: 'Hugging Face', url: 'https://huggingface.co', descKey: 'creditsHuggingFace' },
    { name: 'Vue.js', url: 'https://vuejs.org', descKey: 'creditsVue' },
    { name: 'Quasar Framework', url: 'https://quasar.dev', descKey: 'creditsQuasar' },
    { name: 'PDF.js', url: 'https://mozilla.github.io/pdf.js/', descKey: 'creditsPdfJs' },
    { name: 'idb', url: 'https://github.com/jakearchibald/idb', descKey: 'creditsIdb' },
    { name: 'Fuse.js', url: 'https://www.fusejs.io', descKey: 'creditsFuseJs' },
    { name: 'vite-plugin-monkey', url: 'https://github.com/nicennnnnnnlee/tampermonkey-vite', descKey: 'creditsVitePluginMonkey' },
    { name: 'Google Material Icons', url: 'https://fonts.google.com/icons', descKey: 'creditsMaterialIcons' },
    // External Data Sources
    { name: 'HVDB', url: 'https://hvdb.me', descKey: 'creditsHVDB' },
    { name: 'Chobit', url: 'https://chobit.cc', descKey: 'creditsChobit' },
    { name: 'h2k Frequency Corpus', url: 'https://github.com/lexikon-tools', descKey: 'creditsH2k' },
];
</script>

<template>
    <div class="asmr-settings-panel">

        <!-- ============================================================ -->
        <!-- General Settings                                             -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-general-settings-section-header">{{ t('generalSettings') }}</span>
        <div id="asmr-general-settings" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-general-settings-section-header">
            <SettingsToggle config-key="enableLogging" :label="t('enableLogging')" :sublabel="t('enableLoggingSub')" icon="terminal" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                    <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation">public</i>
                </div>
                <div class="q-item__section column q-item__section--main justify-center">
                    <div class="q-item__label"><span class="text-weight-medium">{{ t('externalPageAccess') }}</span></div>
                    <div class="q-item__label q-item__label--caption text-caption">
                        <span :style="{ color: externalAccessMessageColor }">{{ externalAccessMessage || t('externalPageAccessSub') }}</span>
                    </div>
                </div>
                <div class="q-item__section column q-item__section--side justify-center">
                    <button
                        tabindex="0"
                        type="button"
                        class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable"
                        :class="{ disabled: externalAccessDisabled }"
                        :disabled="externalAccessDisabled"
                        :aria-label="t('externalPageAccess') || 'External page access'"
                        :title="t('externalPageAccess') || 'External page access'"
                        @click="requestExternalPageAccess"
                    >
                        <span class="q-focus-helper"></span>
                        <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                            <i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">{{ externalAccessIcon }}</i>
                        </span>
                    </button>
                </div>
            </div>
        </div>

        <!-- ============================================================ -->
        <!-- Subtitle Settings                                            -->
        <!-- ============================================================ -->
        <div id="asmr-subtitle-settings" class="asmr-settings-section rounded-borders q-list q-list--bordered">
            <SettingsSelect
                config-key="learnerSubtitleMode"
                :label="t('learnerSubtitleMode')"
                :sublabel="t('learnerSubtitleModeSub')"
                :options="learnerSubtitleModeOptions"
                icon="subtitles"
            />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsInput config-key="primarySubtitleLang" :label="t('primaryLang')" :sublabel="t('primaryLangSub')" :placeholder="t('primaryLangPlaceholder')" icon="translate" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsInput config-key="subtitleLang" :label="t('targetLang')" :sublabel="t('targetLangSub')" :placeholder="t('targetLangPlaceholder')" icon="language" />
        </div>

        <!-- ============================================================ -->
        <!-- Feature Toggles                                              -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-feature-settings-section-header">{{ t('featureToggles') }}</span>
        <div id="asmr-feature-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-feature-settings-section-header">
            <template v-for="item in featureToggleItems" :key="item.key">
                <template v-if="!item.hideOnIPhone || !isIPhone">
                    <SettingsToggle
                        :config-key="item.key"
                        :label="t(item.labelKey)"
                        :sublabel="t(item.sublabelKey)"
                        :icon="item.icon"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                </template>
            </template>
            <SettingsInput config-key="galleryAutoSlideshowInterval" :label="t('galleryAutoSlideshowInterval')" :sublabel="t('galleryAutoSlideshowIntervalSub')" placeholder="6" icon="timer" />
        </div>

        <!-- ============================================================ -->
        <!-- Keyboard Shortcuts                                           -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-hotkey-settings-section-header">{{ t('keyboardShortcuts') }}</span>
        <div id="asmr-hotkey-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-hotkey-settings-section-header">
            <SettingsHotkeyInput config-key="hotkeyPlayPause" :label="t('hotkeyPlayPause')" placeholder="Space" icon="play_arrow" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyMute" :label="t('hotkeyMute')" placeholder="m" icon="volume_off" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyFullscreen" :label="t('hotkeyFullscreen')" placeholder="f" icon="fullscreen" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeySeekBack" :label="t('hotkeySeekBack')" placeholder="←" icon="fast_rewind" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeySeekForward" :label="t('hotkeySeekForward')" placeholder="→" icon="fast_forward" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeySeekBackLong" :label="t('hotkeySeekBackLong')" placeholder="j" icon="fast_rewind" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeySeekForwardLong" :label="t('hotkeySeekForwardLong')" placeholder="l" icon="fast_forward" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyVolumeUp" :label="t('hotkeyVolumeUp')" placeholder="↑" icon="volume_up" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyVolumeDown" :label="t('hotkeyVolumeDown')" placeholder="↓" icon="volume_down" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyPrevLine" :label="t('hotkeyPrevLine')" placeholder="[" icon="skip_previous" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyNextLine" :label="t('hotkeyNextLine')" placeholder="]" icon="skip_next" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyPrevTrack" :label="t('hotkeyPrevTrack')" placeholder="p" icon="skip_previous" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyNextTrack" :label="t('hotkeyNextTrack')" placeholder="n" icon="skip_next" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeySpeedUp" :label="t('hotkeySpeedUp')" placeholder=">" icon="speed" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeySpeedDown" :label="t('hotkeySpeedDown')" placeholder="<" icon="speed" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeySpeedReset" :label="t('hotkeySpeedReset')" placeholder="=" icon="speed" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyToggleBlur" :label="t('hotkeyToggleBlur')" placeholder="b" icon="blur_on" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyToggleJP" :label="t('hotkeyToggleJP')" placeholder="J" icon="translate" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyGalleryPrev" :label="t('hotkeyGalleryPrev')" placeholder="←" icon="navigate_before" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyGalleryNext" :label="t('hotkeyGalleryNext')" placeholder="→" icon="navigate_next" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyGalleryExclude" :label="t('hotkeyGalleryExclude')" placeholder="Del" icon="visibility_off" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsHotkeyInput config-key="hotkeyJpdbPopover" :label="t('hotkeyJpdbPopover')" placeholder="Shift+D" icon="menu_book" />
        </div>

        <!-- ============================================================ -->
        <!-- Radio Settings                                               -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-radio-settings-section-header">{{ t('radioSettings') }}</span>
        <div id="asmr-radio-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-radio-settings-section-header">
            <SettingsToggle config-key="playAllInFolder" :label="t('playAll')" :sublabel="t('playAllSub')" icon="playlist_play" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsToggle config-key="shuffle" :label="t('shuffle')" :sublabel="t('shuffleSub')" icon="shuffle" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsToggle config-key="autoProgress" :label="t('autoProgress')" :sublabel="t('autoProgressSub')" icon="fast_forward" />
        </div>

        <!-- ============================================================ -->
        <!-- Playlist Settings                                            -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-playlist-settings-section-header">{{ t('playlistSettings') }}</span>
        <div id="asmr-playlist-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-playlist-settings-section-header">
            <SettingsToggle config-key="playlistPlayAllInFolder" :label="t('playAll')" :sublabel="t('playAllSub')" icon="playlist_play" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsToggle config-key="playlistShuffle" :label="t('shuffle')" :sublabel="t('shuffleSub')" icon="shuffle" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsToggle config-key="playlistLoopPlaylist" :label="t('loopPlaylist')" :sublabel="t('loopPlaylistSub')" icon="repeat" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsToggle config-key="playlistAutoProgress" :label="t('autoProgress')" :sublabel="t('autoProgressSub')" icon="fast_forward" />
        </div>

        <!-- ============================================================ -->
        <!-- Folder & Track Pool Settings                                -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-folder-pool-settings-section-header">{{ t('folderPoolSettings') }}</span>
        <div id="asmr-folder-pool-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-folder-pool-settings-section-header">
            <SettingsToggle config-key="playlistUseFlatTracks" :label="t('trackPoolAllFolders')" :sublabel="t('trackPoolAllFoldersSub')" icon="view_list" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsToggle config-key="sePref" :label="t('sePref')" :sublabel="t('sePrefSub')" icon="surround_sound" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsToggle config-key="bgmPref" :label="t('bgmPref')" :sublabel="t('bgmPrefSub')" icon="music_note" />
        </div>

        <!-- ============================================================ -->
        <!-- Magic Search (Vector Search)                                 -->
        <!-- ============================================================ -->
        <!-- Semantic Search uses local embeddings (multilingual-e5-small) — no API key needed -->

        <!-- ============================================================ -->
        <!-- Whisper Settings                                             -->
        <!-- ============================================================ -->
        <template v-if="sectionVisibility.whisper">
            <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-whisper-settings-section-header">{{ t('whisperSettings') }}</span>
            <div id="asmr-whisper-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-whisper-settings-section-header">
                <!-- Download Whisper Model -->
                <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                    <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                        <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation">cloud_download</i>
                    </div>
                    <div class="q-item__section column q-item__section--main justify-center">
                        <div class="q-item__label"><span class="text-weight-medium">{{ t('downloadWhisperModel') }}</span></div>
                        <div class="q-item__label q-item__label--caption text-caption">
                            <span class="text-weight-medium" :style="{ color: whisperDownloadLabelColor }">{{ whisperDownloadLabel }}</span>
                        </div>
                    </div>
                    <div class="q-item__section column q-item__section--side justify-center">
                        <button
                            tabindex="0"
                            type="button"
                            class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable"
                            :class="{ disabled: whisperDownloadDisabled }"
                            :disabled="whisperDownloadDisabled"
                            :aria-label="t('downloadWhisperModel') || 'Download Whisper model'"
                            :title="t('downloadWhisperModel') || 'Download Whisper model'"
                            @click="downloadWhisperModel"
                        >
                            <span class="q-focus-helper"></span>
                            <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                                <i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">{{ whisperDownloadIcon }}</i>
                            </span>
                        </button>
                    </div>
                </div>
                <div class="q-px-md q-pb-md asmr-settings-hint">
                    <div class="text-caption asmr-settings-muted asmr-settings-hint-text" :style="{ color: whisperModelStatusColor }">{{ whisperModelStatusText }}</div>
                </div>
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="alwaysTranscribe" :label="t('alwaysTranscribe')" :sublabel="t('alwaysTranscribeSub')" icon="auto_fix_high" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsRangeSelect
                    config-key="whisperModelPreset"
                    :label="t('whisperModelPreset')"
                    :sublabel="t('whisperModelPresetSub')"
                    :options="whisperPresetOptions"
                    :hint="whisperPresetHint"
                    hint-color="var(--asmr-settings-warning)"
                    icon="tune"
                />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle
                    config-key="whisperAutoWarmup"
                    :label="t('whisperAutoWarmup')"
                    :sublabel="whisperAutoWarmupSublabel"
                    icon="downloading"
                />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsSelect
                    config-key="whisperLanguage"
                    :label="t('whisperLanguage')"
                    :sublabel="t('whisperLanguageSub')"
                    :options="whisperLanguageOptions"
                    icon="record_voice_over"
                />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsRangeSelect
                    config-key="whisperLiveChunkSec"
                    :label="t('whisperContextWindow')"
                    :sublabel="t('whisperContextWindowSub')"
                    :options="whisperContextOptions"
                    icon="graphic_eq"
                />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsRangeSelect
                    config-key="whisperLiveOverlapSec"
                    :label="t('whisperWindowOverlap')"
                    :sublabel="t('whisperWindowOverlapSub')"
                    :options="whisperOverlapOptions"
                    icon="join_inner"
                />
                <SettingsToggle config-key="forceWhisperWasm" :label="t('forceWhisperWasm')" :sublabel="t('forceWhisperWasmSub')" icon="developer_board_off" />

                <!-- ---------------------------------------------------- -->
                <!-- Advanced (collapsed by default)                      -->
                <!-- ---------------------------------------------------- -->
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                    <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                        <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation">science</i>
                    </div>
                    <div class="q-item__section column q-item__section--main justify-center">
                        <div class="q-item__label"><span class="text-weight-medium">{{ t('whisperAdvanced') }}</span></div>
                        <div class="q-item__label q-item__label--caption text-caption">{{ t('whisperAdvancedSub') }}</div>
                    </div>
                    <div class="q-item__section column q-item__section--side justify-center">
                        <button
                            type="button"
                            class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable"
                            data-asmr-whisper-advanced-toggle
                            :aria-expanded="whisperAdvancedOpen ? 'true' : 'false'"
                            :aria-label="t('whisperAdvanced')"
                            @click="whisperAdvancedOpen = !whisperAdvancedOpen"
                        >
                            <span class="q-focus-helper"></span>
                            <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                                {{ whisperAdvancedOpen ? t('whisperAdvancedHide') : t('whisperAdvancedShow') }}
                            </span>
                        </button>
                    </div>
                </div>

                <template v-if="whisperAdvancedOpen">
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <SettingsValidatedInput
                        config-key="whisperCustomModelId"
                        :label="t('whisperCustomModelId')"
                        :sublabel="t('whisperCustomModelIdSub')"
                        :invalid-text="t('whisperCustomModelIdInvalid')"
                        :active-text="t('whisperCustomModelIdActive')"
                        :validate="isHuggingFaceModelId"
                        placeholder="onnx-community/whisper-small_timestamped"
                        icon="hub"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <SettingsSelect
                        config-key="whisperEncoderDtype"
                        :label="t('whisperEncoderDtype')"
                        :sublabel="t('whisperEncoderDtypeSub')"
                        :options="whisperDtypeOptions"
                        :hint="whisperEncoderDtypeHint"
                        icon="memory"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <SettingsSelect
                        config-key="whisperDecoderDtype"
                        :label="t('whisperDecoderDtype')"
                        :sublabel="t('whisperDecoderDtypeSub')"
                        :options="whisperDtypeOptions"
                        :hint="whisperDecoderDtypeHint"
                        icon="memory"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <SettingsSelect
                        config-key="whisperExecutionDevice"
                        :label="t('whisperExecutionDevice')"
                        :sublabel="t('whisperExecutionDeviceSub')"
                        :options="whisperDeviceOptions"
                        :hint="whisperExecutionDeviceHint"
                        :hint-color="whisperExecutionDeviceHintColor"
                        icon="developer_board"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <SettingsNumberInput
                        config-key="whisperLiveChunkSec"
                        :label="t('whisperAdvancedChunkSec')"
                        :sublabel="t('whisperAdvancedChunkSecSub')"
                        :min="8"
                        :max="29"
                        :step="1"
                        :invalid-text="whisperNumberInvalidText(8, 29)"
                        icon="graphic_eq"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <SettingsNumberInput
                        config-key="whisperLiveOverlapSec"
                        :label="t('whisperAdvancedOverlapSec')"
                        :sublabel="t('whisperAdvancedOverlapSecSub')"
                        :min="0"
                        :max="15"
                        :step="1"
                        :invalid-text="whisperNumberInvalidText(0, 15)"
                        :hint="whisperOverlapConflictHint"
                        hint-color="var(--asmr-settings-warning)"
                        icon="join_inner"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <div class="q-px-md q-pb-sm asmr-settings-hint">
                        <div class="text-caption asmr-settings-muted asmr-settings-hint-text">{{ t('whisperAntiRepetitionSub') }}</div>
                    </div>
                    <SettingsNumberInput
                        config-key="whisperNoRepeatNgramSize"
                        :label="t('whisperNoRepeatNgramSize')"
                        :sublabel="t('whisperNoRepeatNgramSizeSub')"
                        :min="0"
                        :max="10"
                        :step="1"
                        :invalid-text="whisperNumberInvalidText(0, 10)"
                        :hint="whisperNgramHint"
                        hint-color="var(--asmr-settings-warning)"
                        icon="repeat_on"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <SettingsNumberInput
                        config-key="whisperRepetitionPenalty"
                        :label="t('whisperRepetitionPenalty')"
                        :sublabel="t('whisperRepetitionPenaltySub')"
                        :min="1"
                        :max="2"
                        :step="0.01"
                        :invalid-text="whisperNumberInvalidText(1, 2)"
                        :hint="whisperPenaltyHint"
                        hint-color="var(--asmr-settings-warning)"
                        icon="repeat_one_on"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <!-- Spoken Language is already a row of this same section a
                         few lines above, so it is not repeated here. -->
                    <SettingsSelect
                        config-key="whisperTask"
                        :label="t('whisperTask')"
                        :sublabel="t('whisperTaskSub')"
                        :options="whisperTaskOptions"
                        icon="translate"
                    />
                    <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                    <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                        <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                            <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation">restart_alt</i>
                        </div>
                        <div class="q-item__section column q-item__section--main justify-center">
                            <div class="q-item__label"><span class="text-weight-medium">{{ t('whisperAdvancedReset') }}</span></div>
                            <div class="q-item__label q-item__label--caption text-caption">{{ t('whisperAdvancedResetSub') }}</div>
                            <div
                                v-if="whisperAdvancedResetNotice"
                                class="q-item__label q-item__label--caption text-caption asmr-settings-active-text"
                                role="status"
                            >{{ whisperAdvancedResetNotice }}</div>
                        </div>
                        <div class="q-item__section column q-item__section--side justify-center">
                            <button
                                type="button"
                                class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable"
                                data-asmr-whisper-advanced-reset
                                :aria-label="t('whisperAdvancedReset')"
                                @click="resetWhisperAdvanced"
                            >
                                <span class="q-focus-helper"></span>
                                <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                                    {{ t('whisperAdvancedResetAction') }}
                                </span>
                            </button>
                        </div>
                    </div>
                </template>
            </div>
        </template>

        <!-- ============================================================ -->
        <!-- Translation Settings                                         -->
        <!-- ============================================================ -->
        <template v-if="sectionVisibility.translation">
            <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-translation-settings-section-header">{{ t('translationSettings') }}</span>
            <div id="asmr-translation-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-translation-settings-section-header">
                <SettingsToggle config-key="translateCnToJp" :label="t('translateCnToJp')" :sublabel="t('translateCnToJpSub')" icon="swap_horiz" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsInput config-key="translationApiEndpoint" :label="t('translationApiEndpoint')" :sublabel="t('translationApiEndpointSub')" placeholder="https://api.example.com/v1/chat/completions" icon="hub" input-type="url" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsInput config-key="translationApiModel" :label="t('translationApiModel')" :sublabel="t('translationApiModelSub')" placeholder="gpt-4o-mini" icon="smart_toy" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsInput config-key="translationApiKey" :label="t('translationApiKey')" :sublabel="t('translationApiKeySub')" placeholder="Optional bearer token" icon="key" input-type="password" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">

                <!-- Clear Translation Cache -->
                <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                    <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                        <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation">delete_sweep</i>
                    </div>
                    <div class="q-item__section column q-item__section--main justify-center">
                        <div class="q-item__label"><span class="text-weight-medium">{{ t('clearTranslationCache') }}</span></div>
                        <div class="q-item__label q-item__label--caption text-caption">{{ t('clearTranslationCacheSub') }}</div>
                    </div>
                    <div class="q-item__section column q-item__section--side justify-center">
                        <button
                            tabindex="0"
                            type="button"
                            class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable"
                            :aria-label="t('clearTranslationCache') || 'Clear translation cache'"
                            :title="t('clearTranslationCache') || 'Clear translation cache'"
                            @click="clearTranslationCache"
                        >
                            <span class="q-focus-helper"></span>
                            <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                                <i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">delete_sweep</i>
                            </span>
                        </button>
                    </div>
                </div>
            </div>
        </template>

        <!-- ============================================================ -->
        <!-- JPDB Integration Settings                                    -->
        <!-- ============================================================ -->
        <template v-if="sectionVisibility.jpdb">
            <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-jpdb-settings-section-header">{{ t('jpdbSection') }}</span>
            <div id="asmr-jpdb-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-jpdb-settings-section-header">
                <SettingsInput config-key="jpdbApiToken" :label="t('jpdbApiToken')" :sublabel="t('jpdbApiTokenSub')" :placeholder="t('jpdbApiTokenPlaceholder')" icon="key" input-type="password" />
                <div class="q-item asmr-settings-item" style="min-height: 36px; padding: 4px 16px;">
                    <a href="https://jpdb.io/settings#:~:text=in%20the%20future.-,Account%20information,-Username" target="_blank" rel="noopener noreferrer" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable" style="text-decoration: none; font-size: 0.85em;">
                        <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                            <i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation" style="font-size: 18px;">open_in_new</i>
                            <span class="q-ml-xs">{{ t('jpdbGetApiKey') }}</span>
                        </span>
                    </a>
                </div>
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="jpdbShowFurigana" :label="t('jpdbShowFurigana')" :sublabel="t('jpdbShowFuriganaSub')" icon="translate" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="jpdbSiteFurigana" :label="t('jpdbSiteFurigana')" :sublabel="t('jpdbSiteFuriganaSub')" icon="language" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="jpdbSubtitleFurigana" :label="t('jpdbSubtitleFurigana')" :sublabel="t('jpdbSubtitleFuriganaSub')" icon="subtitles" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="jpdbShowPitchAccent" :label="t('jpdbShowPitchAccent')" :sublabel="t('jpdbShowPitchAccentSub')" icon="graphic_eq" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsInput config-key="jpdbMiningDeck" :label="t('jpdbMiningDeck')" :sublabel="t('jpdbMiningDeckSub')" placeholder="Mining" icon="style" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="jpdbAddToForq" :label="t('jpdbAddToForq')" :sublabel="t('jpdbAddToForqSub')" icon="priority_high" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="jpdbDisableReviews" :label="t('jpdbDisableReviews')" :sublabel="t('jpdbDisableReviewsSub')" icon="grading" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="jpdbUseTwoGrades" :label="t('jpdbUseTwoGrades')" :sublabel="t('jpdbUseTwoGradesSub')" icon="thumbs_up_down" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsInput config-key="jpdbNeverForgetDeck" :label="t('jpdbNeverForgetDeck')" :sublabel="t('jpdbNeverForgetDeckSub')" placeholder="never-forget" icon="favorite" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsInput config-key="jpdbBlacklistDeck" :label="t('jpdbBlacklistDeck')" :sublabel="t('jpdbBlacklistDeckSub')" placeholder="blacklist" icon="block" />
            </div>
        </template>

        <!-- ============================================================ -->
        <!-- Auto Progress Settings                                       -->
        <!-- ============================================================ -->
        <template v-if="sectionVisibility.autoprogress">
            <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-autoprogress-settings-section-header">{{ t('autoProgressSection') }}</span>
            <div id="asmr-autoprogress-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-autoprogress-settings-section-header">
                <SettingsToggle config-key="autoProgressMarked" :label="t('autoProgressMarked')" :sublabel="t('autoProgressMarkedDesc')" icon="bookmark" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="autoProgressListening" :label="t('autoProgressListening')" :sublabel="t('autoProgressListeningDesc')" icon="headset" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="autoProgressListened" :label="t('autoProgressListened')" :sublabel="t('autoProgressListenedDesc')" icon="check" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="autoProgressReplay" :label="t('autoProgressReplay')" :sublabel="t('autoProgressReplayDesc')" icon="replay" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsToggle config-key="autoProgressPostponed" :label="t('autoProgressPostponed')" :sublabel="t('autoProgressPostponedDesc')" icon="schedule" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsInput config-key="autoProgressReplayThreshold" :label="t('autoProgressReplayThreshold')" :sublabel="t('autoProgressReplayThresholdDesc')" placeholder="2" icon="repeat_one" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">
                <SettingsInput config-key="autoProgressRadioSkipThreshold" :label="t('autoProgressRadioSkipThreshold')" :sublabel="t('autoProgressRadioSkipThresholdDesc')" placeholder="3" icon="visibility_off" />
            </div>
        </template>

        <!-- ============================================================ -->
        <!-- Storage & Data                                               -->
        <!-- ============================================================ -->
        <template v-if="sectionVisibility.storage">
            <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-storage-settings-section-header">{{ t('storageData') }}</span>
            <div id="asmr-storage-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-storage-settings-section-header">
                <SettingsToggle config-key="autoCacheAudio" :label="t('autoCacheAudio')" :sublabel="t('autoCacheAudioSub')" icon="offline_pin" />
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">

                <!-- Backup -->
                <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                    <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                        <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true">save_alt</i>
                    </div>
                    <div class="q-item__section column q-item__section--main justify-center">
                        <div class="q-item__label"><span class="text-weight-medium">{{ t('backupSettings') }}</span></div>
                        <div class="q-item__label q-item__label--caption text-caption">{{ t('backupSettingsSub') }}</div>
                    </div>
                    <div class="q-item__section column q-item__section--side justify-center">
                        <button type="button" data-testid="settings-backup" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable" :aria-label="t('backupSettings') || 'Backup settings'" :title="t('backupSettings') || 'Backup settings'" @click="backupSettings">
                            <span class="q-btn__content text-center col items-center row"><i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">download</i></span>
                        </button>
                    </div>
                </div>
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">

                <!-- Restore -->
                <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                    <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                        <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true">upload</i>
                    </div>
                    <div class="q-item__section column q-item__section--main justify-center">
                        <div class="q-item__label"><span class="text-weight-medium">{{ t('restoreSettings') }}</span></div>
                        <div class="q-item__label q-item__label--caption text-caption">{{ t('restoreSettingsSub') }}</div>
                    </div>
                    <div class="q-item__section column q-item__section--side justify-center">
                        <button type="button" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable" :aria-label="t('restoreSettings') || 'Restore settings'" :title="t('restoreSettings') || 'Restore settings'" @click="restoreSettings">
                            <span class="q-btn__content text-center col items-center row"><i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">upload</i></span>
                        </button>
                    </div>
                </div>
                <hr class="q-separator q-separator--horizontal asmr-settings-separator">

                <!-- Factory Reset -->
                <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                    <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                        <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true">delete_forever</i>
                    </div>
                    <div class="q-item__section column q-item__section--main justify-center">
                        <div class="q-item__label"><span class="text-weight-medium">{{ t('factoryReset') }}</span></div>
                        <div class="q-item__label q-item__label--caption text-caption">{{ t('factoryResetSub') }}</div>
                    </div>
                    <div class="q-item__section column q-item__section--side justify-center">
                        <button type="button" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable asmr-nuke-btn" :aria-label="t('factoryReset') || 'Factory reset'" :title="t('factoryReset') || 'Factory reset'" @click="factoryReset">
                            <span class="q-btn__content text-center col items-center row"><i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">warning</i></span>
                        </button>
                    </div>
                </div>
            </div>
        </template>

        <!-- ============================================================ -->
        <!-- Emergency Playlist Backup                                    -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-emergency-export-section-header">{{ t('emergencyExport') }}</span>
        <div id="asmr-emergency-export-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-emergency-export-section-header">
            <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                    <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true">medical_services</i>
                </div>
                <div class="q-item__section column q-item__section--main justify-center">
                    <div class="q-item__label"><span class="text-weight-medium">{{ t('emergencyExportTitle') }}</span></div>
                    <div class="q-item__label q-item__label--caption text-caption">{{ t('emergencyExportSub') }}</div>
                </div>
            </div>
            <div class="q-px-md q-pb-md row q-gutter-sm">
                <button type="button" data-testid="emergency-export-json" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable q-btn--dense" :disabled="emergencyExportBusy" @click="emergencyExport('json')">
                    <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                        <i class="q-icon notranslate material-icons q-mr-xs" aria-hidden="true" role="presentation" style="font-size: 16px">download</i>
                        {{ t('emergencyExportJson') }}
                    </span>
                </button>
                <button type="button" data-testid="emergency-export-csv" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable q-btn--dense" :disabled="emergencyExportBusy" @click="emergencyExport('csv')">
                    <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                        <i class="q-icon notranslate material-icons q-mr-xs" aria-hidden="true" role="presentation" style="font-size: 16px">table_view</i>
                        {{ t('emergencyExportCsv') }}
                    </span>
                </button>
                <button type="button" data-testid="emergency-export-txt" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable q-btn--dense" :disabled="emergencyExportBusy" @click="emergencyExport('txt')">
                    <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                        <i class="q-icon notranslate material-icons q-mr-xs" aria-hidden="true" role="presentation" style="font-size: 16px">notes</i>
                        {{ t('emergencyExportTxt') }}
                    </span>
                </button>
                <button type="button" data-testid="emergency-export-drive" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable q-btn--dense" :disabled="emergencyExportBusy" @click="emergencyDriveBackup">
                    <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                        <i class="q-icon notranslate material-icons q-mr-xs" aria-hidden="true" role="presentation" style="font-size: 16px">add_to_drive</i>
                        {{ t('emergencyDriveUpload') }}
                    </span>
                </button>
            </div>
            <div v-if="emergencyExportStatus" class="q-px-md q-pb-md text-caption" data-testid="emergency-export-status">{{ emergencyExportStatus }}</div>
        </div>

        <!-- ============================================================ -->
        <!-- Proxy Settings                                               -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-proxy-settings-section-header">{{ t('dlsiteProxy') }}</span>
        <div id="asmr-proxy-settings-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-proxy-settings-section-header">
            <SettingsInput config-key="apiProxyUrl" :label="t('apiProxyUrl')" :sublabel="t('apiProxyUrlSub')" placeholder="https://asmr-api-proxy.your-name.workers.dev" icon="cloud_sync" />
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <SettingsInput config-key="dlsiteProxyUrl" :label="t('dlsiteProxyUrl')" :sublabel="t('dlsiteProxyUrlSub')" placeholder="https://your-worker.workers.dev" icon="vpn_lock" />
            <div class="q-px-md q-pb-md">
                <details class="asmr-setup-guide">
                    <summary class="text-primary text-weight-medium">{{ t('dlsiteProxyUrlSetup') }}</summary>
                    <div class="asmr-guide-content">
                        <!-- eslint-disable-next-line vue/no-v-html -->
                        <div v-html="t('dlsiteProxyFullGuide')"></div>
                        <div class="text-weight-medium q-mt-md q-mb-sm">{{ t('dlsiteProxyWorkerCode') }}</div>
                        <pre class="asmr-code-block">{{ proxyWorkerCode }}</pre>
                        <div class="row justify-end q-mt-sm">
                            <button type="button" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable q-btn--dense asmr-copy-code-btn" @click="copyProxyCode">
                                <span class="q-focus-helper"></span>
                                <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                                    <i class="q-icon notranslate material-icons q-mr-xs" aria-hidden="true" role="presentation" style="font-size: 16px">{{ proxyCopied ? 'check' : 'content_copy' }}</i>
                                    {{ proxyCopied ? t('copied') : t('copyCode') }}
                                </span>
                            </button>
                        </div>
                    </div>
                </details>
            </div>
        </div>

        <!-- ============================================================ -->
        <!-- About & Links                                                -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-about-section-header">{{ t('aboutHeader') }}</span>
        <div id="asmr-about-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-about-section-header">
            <div class="q-item items-center asmr-settings-item">
                <div class="q-item__section q-item__section--avatar">
                    <i class="q-icon material-icons asmr-settings-icon" aria-hidden="true">translate</i>
                </div>
                <div class="q-item__section q-item__section--main">
                    <a class="text-weight-medium text-primary" href="https://yomureader.com/" target="_blank" rel="noopener noreferrer">よむ Yomu Reader</a>
                    <div class="row q-gutter-x-md">
                        <a class="text-primary" href="https://yomureader.com/install" target="_blank" rel="noopener noreferrer">{{ t('yomuInstall') }}</a>
                        <a class="text-primary" href="https://yomureader.com/learn/" target="_blank" rel="noopener noreferrer">{{ t('yomuGuide') }}</a>
                    </div>
                </div>
            </div>
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                    <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation">menu_book</i>
                </div>
                <div class="q-item__section column q-item__section--main justify-center">
                    <div class="q-item__label"><span class="text-weight-medium">{{ t('readmeDocs') }}</span></div>
                    <div class="q-item__label q-item__label--caption text-caption">{{ t('readmeDocsSub') }}</div>
                </div>
                <div class="q-item__section column q-item__section--side justify-center">
                    <a :href="GITHUB_URL" target="_blank" rel="noopener noreferrer" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable" style="text-decoration: none" :aria-label="t('readmeDocs') || 'Documentation & Source'" :title="t('readmeDocs') || 'Documentation & Source'">
                        <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                            <i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">open_in_new</i>
                        </span>
                    </a>
                </div>
            </div>
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                    <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation">bug_report</i>
                </div>
                <div class="q-item__section column q-item__section--main justify-center">
                    <div class="q-item__label"><span class="text-weight-medium">{{ t('reportIssue') }}</span></div>
                    <div class="q-item__label q-item__label--caption text-caption">{{ t('reportIssueSub') }}</div>
                </div>
                <div class="q-item__section column q-item__section--side justify-center">
                    <a :href="GITHUB_URL + '/issues'" target="_blank" rel="noopener noreferrer" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable" style="text-decoration: none" :aria-label="t('reportIssue') || 'Report an issue'" :title="t('reportIssue') || 'Report an issue'">
                        <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                            <i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">open_in_new</i>
                        </span>
                    </a>
                </div>
            </div>
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-settings-item">
                <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                    <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation" style="color: #7289da">forum</i>
                </div>
                <div class="q-item__section column q-item__section--main justify-center">
                    <div class="q-item__label"><span class="text-weight-medium">{{ t('discordLabel') }}</span></div>
                    <div class="q-item__label q-item__label--caption text-caption">{{ t('discordSub') }}</div>
                </div>
                <div class="q-item__section column q-item__section--side justify-center">
                    <button class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable" @click="copyDiscord" :aria-label="t('discordCopy') || 'Copy username'" :title="t('discordCopy') || 'Copy username'">
                        <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                            <i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">content_copy</i>
                        </span>
                    </button>
                </div>
            </div>
            <hr class="q-separator q-separator--horizontal asmr-settings-separator">
            <div role="listitem" class="q-py-sm q-item q-item-type row no-wrap asmr-donate-item">
                <div class="q-item__section column q-item__section--avatar q-item__section--side justify-center">
                    <i class="q-icon notranslate material-icons asmr-settings-icon" aria-hidden="true" role="presentation" style="color: #e57373">volunteer_activism</i>
                </div>
                <div class="q-item__section column q-item__section--main justify-center">
                    <div class="q-item__label"><span class="text-weight-medium">{{ t('donateLabel') }}</span></div>
                    <div class="q-item__label q-item__label--caption text-caption" style="line-height: 1.4">{{ t('donateSub') }}</div>
                </div>
                <div class="q-item__section column q-item__section--side justify-center">
                    <a href="https://paypal.me/HenryRussell163" target="_blank" rel="noopener noreferrer" class="q-btn q-btn-item non-selectable no-outline q-btn--standard q-btn--rectangle q-btn--actionable q-focusable q-hoverable asmr-donate-btn" style="text-decoration: none" :aria-label="t('donateLabel') || 'Support Development'" :title="t('donateLabel') || 'Support Development'">
                        <span class="q-btn__content text-center col items-center q-anchor--skip justify-center row">
                            <i class="q-icon notranslate material-icons" aria-hidden="true" role="presentation">favorite</i>
                        </span>
                    </a>
                </div>
            </div>
        </div>

        <!-- ============================================================ -->
        <!-- Credits                                                      -->
        <!-- ============================================================ -->
        <span class="text-weight-medium text-center flex q-my-md asmr-settings-header" id="asmr-credits-section-header">{{ t('creditsHeader') }}</span>
        <div id="asmr-credits-section" class="asmr-settings-section rounded-borders q-list q-list--bordered" role="group" aria-labelledby="asmr-credits-section-header">
            <div class="q-pa-md text-caption asmr-settings-muted">
                <div class="q-mb-sm">{{ t('creditsSub') }}</div>
                <ul class="asmr-credits-list q-pl-md q-my-sm" style="list-style: disc; margin: 0;">
                    <li v-for="credit in credits" :key="credit.name">
                        <a :href="credit.url" target="_blank" rel="noopener" class="text-primary">{{ credit.name }}</a> - {{ t(credit.descKey) }}
                    </li>
                </ul>
            </div>
        </div>

    </div>
</template>

<style scoped>
/* Base settings styles are in src/styles/components/_settings.css */

.asmr-donate-btn {
    background: linear-gradient(135deg, #e57373, #ef5350);
    color: white;
    transition: filter 0.2s, transform 0.2s;
}

.asmr-donate-btn:hover {
    filter: brightness(1.15);
    transform: scale(1.05);
}
</style>
