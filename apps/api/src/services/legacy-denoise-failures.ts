import type { RecordingMetadata } from '@itc/domain';

/**
 * Terminal errors that the server pipeline can recover from by preparing the
 * analysis copy again. Permanent input failures are deliberately absent.
 */
export const LEGACY_DENOISE_ERRORS: ReadonlySet<string> = new Set([
  'denoised_audio_unavailable',
  'denoiser_overloaded',
  'denoiser_unavailable',
  'denoise_unavailable',
  'server_denoise_not_configured',
  'denoise_timeout',
  'denoise_failed'
]);

/**
 * Returns the code to reset for a recording that failed before the server
 * pipeline existed. Older jobs recorded `denoised_audio_unavailable` on the
 * queue entry only, so the artifact alone is not enough evidence.
 */
export function legacyDenoiseFailureCode(
  recording: RecordingMetadata,
  job?: { errorCode?: string }
): string | undefined {
  if (recording.analysisState !== 'error') return undefined;
  const audio = recording.denoisedAnalysisAudio;
  if (audio?.state === 'ready' && audio.syncState === 'uploaded') return undefined;
  if (audio?.errorCode && LEGACY_DENOISE_ERRORS.has(audio.errorCode)) return audio.errorCode;
  return job?.errorCode && LEGACY_DENOISE_ERRORS.has(job.errorCode) ? job.errorCode : undefined;
}
