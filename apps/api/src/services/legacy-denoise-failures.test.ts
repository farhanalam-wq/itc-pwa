import { expect, test } from 'bun:test';
import type { RecordingMetadata } from '@itc/domain';
import { legacyDenoiseFailureCode } from './legacy-denoise-failures';

function recording(overrides: Partial<RecordingMetadata> = {}): RecordingMetadata {
  return {
    id: 'recording-1',
    startedAt: '2026-11-22T10:00:00.000Z',
    durationSeconds: 60,
    mimeType: 'audio/webm',
    byteLength: 1024,
    syncState: 'uploaded',
    analysisState: 'error',
    ...overrides
  };
}

test('resets a device overload recorded on the artifact', () => {
  const failed = recording({
    denoisedAnalysisAudio: { state: 'failed', source: 'device', errorCode: 'denoiser_overloaded' }
  });

  expect(legacyDenoiseFailureCode(failed)).toBe('denoiser_overloaded');
});

test('resets a legacy job that only recorded the denoise error', () => {
  const failed = recording();

  expect(legacyDenoiseFailureCode(failed, { errorCode: 'denoised_audio_unavailable' }))
    .toBe('denoised_audio_unavailable');
});

test('prefers the artifact error when both are present', () => {
  const failed = recording({
    denoisedAnalysisAudio: { state: 'failed', source: 'device', errorCode: 'denoiser_unavailable' }
  });

  expect(legacyDenoiseFailureCode(failed, { errorCode: 'denoised_audio_unavailable' }))
    .toBe('denoiser_unavailable');
});

test('never resets permanent input failures', () => {
  expect(legacyDenoiseFailureCode(recording(), { errorCode: 'audio_too_large' })).toBeUndefined();
  expect(legacyDenoiseFailureCode(recording(), { errorCode: 'original_audio_unavailable' })).toBeUndefined();
  expect(legacyDenoiseFailureCode(recording({
    denoisedAnalysisAudio: { state: 'failed', source: 'device', errorCode: 'empty_audio' }
  }))).toBeUndefined();
});

test('skips recordings that are not terminally failed or already have a server artifact', () => {
  expect(legacyDenoiseFailureCode(recording({ analysisState: 'transcribing' }), {
    errorCode: 'denoised_audio_unavailable'
  })).toBeUndefined();
  expect(legacyDenoiseFailureCode(recording({
    denoisedAnalysisAudio: {
      state: 'ready',
      source: 'device',
      syncState: 'uploaded',
      objectKey: 'analysis.webm',
      sha256: 'a'.repeat(64),
      sampleRateHz: 48_000,
      durationSeconds: 60
    }
  }), { errorCode: 'denoised_audio_unavailable' })).toBeUndefined();
});
