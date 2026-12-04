import { hasUploadedAnalysisAudio, isAnalysisAudioPending } from '@itc/domain';
import type { AnalysisState, ConversationAnalysisState, RecordingMetadata } from '@itc/domain';

export const analysisStateDetails: Record<AnalysisState, { label: string; detail: string }> = {
  not_started: { label: 'Waiting to prepare audio', detail: 'The recording is stored; audio preparation has not started.' },
  preparing: { label: 'Preparing audio', detail: 'The server is decoding and validating the original recording.' },
  denoising: { label: 'Removing background noise', detail: 'The server is preparing the denoised analysis copy.' },
  transcribing: { label: 'Transcribing', detail: 'The denoised audio is being diarized and transcribed.' },
  analyzing: { label: 'Building sales analysis', detail: 'The transcript is being turned into evidence-linked findings.' },
  ready: { label: 'Transcript ready', detail: 'Transcript text is available from the prepared analysis audio.' },
  error: { label: 'Analysis needs attention', detail: 'The audio is stored; analysis needs attention.' }
};

export const conversationAnalysisLabels: Record<ConversationAnalysisState, string> = {
  not_started: 'Sales analysis not started',
  queued: 'Sales analysis queued',
  processing: 'Sales analysis processing',
  completed: 'Sales analysis ready',
  failed: 'Sales analysis failed'
};

const audioPreparationFailureCodes = new Set([
  'unsupported_audio_format',
  'audio_too_large',
  'empty_audio',
  'denoised_audio_duration_mismatch',
  'denoise_output_too_large',
  'original_audio_unavailable'
]);

export function audioPreparationErrorCode(recording: RecordingMetadata): string | undefined {
  return recording.denoisedAnalysisAudio?.errorCode;
}

export function isAudioPreparationFailure(recording: RecordingMetadata): boolean {
  const audio = recording.denoisedAnalysisAudio;
  if (recording.analysisState !== 'error' || !audio?.errorCode || audio.state === 'ready') return false;
  const code = audio.errorCode;
  return code.startsWith('denoise_')
    || code.startsWith('server_denoise_')
    || code.startsWith('original_audio_')
    || audioPreparationFailureCodes.has(code);
}

export function canRetryAudioPreparation(recording: RecordingMetadata): boolean {
  if (!isAudioPreparationFailure(recording)) return false;
  const code = audioPreparationErrorCode(recording);
  if (!code) return false;
  // These cannot succeed on retry: the original is missing, too long, empty, or
  // the prepared audio exceeds a transport limit. Keep the original playable.
  return !['original_audio_unavailable', 'audio_too_large', 'empty_audio', 'denoise_input_too_large', 'denoise_output_too_large'].includes(code);
}

export function audioPreparationFailureCopy(recording: RecordingMetadata): string {
  switch (audioPreparationErrorCode(recording)) {
    case 'audio_too_large':
      return 'This recording exceeds the 10-minute analysis limit. The original stays playable; record a shorter conversation for analysis.';
    case 'unsupported_audio_format':
      return 'The stored audio could not be decoded. The original stays playable.';
    case 'empty_audio':
      return 'No usable speech was detected in this recording.';
    case 'denoised_audio_duration_mismatch':
      return 'The prepared audio did not match the recording duration.';
    case 'denoise_output_too_large':
      return 'The prepared audio exceeded the analysis size limit. Ask the API operator to check the denoising configuration.';
    case 'denoise_input_too_large':
      return 'The prepared audio exceeded the denoise transport limit. Ask the API operator to check the denoising configuration.';
    case 'original_audio_unavailable':
      return 'The stored original is unavailable. Re-upload or re-record before analysis.';
    default:
      return recording.denoisedAnalysisAudio?.errorMessage
        ?? 'The server could not prepare the analysis copy. The original stays playable.';
  }
}

export function analysisStateLabel(recording: RecordingMetadata): string {
  if (recording.analysisState === 'error') {
    return isAudioPreparationFailure(recording) ? 'Audio preparation failed' : 'Transcription failed';
  }
  return analysisStateDetails[recording.analysisState].label;
}

export function conversationAnalysisStatusLabel(recording: RecordingMetadata): string {
  if (hasUploadedAnalysisAudio(recording)) {
    return recording.conversationAnalysisState
      ? conversationAnalysisLabels[recording.conversationAnalysisState]
      : conversationAnalysisLabels.not_started;
  }
  if (recording.analysisState === 'error') return 'Sales analysis unavailable';
  if (recording.analysisState === 'transcribing' || recording.analysisState === 'analyzing') {
    return 'Sales analysis waits for transcript';
  }
  return 'Sales analysis waits for audio';
}

export function artifactSourceLabel(recording: RecordingMetadata): string {
  return recording.denoisedAnalysisAudio?.source === 'device' ? 'Prepared on device' : 'Prepared on server';
}

export function isAnalysisAudioPreparing(recording: RecordingMetadata): boolean {
  return isAnalysisAudioPending(recording)
    || ['queued', 'initializing', 'preparing', 'denoising', 'processing'].includes(recording.denoisedAnalysisAudio?.state ?? '');
}
