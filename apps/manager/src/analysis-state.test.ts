import { expect, test } from 'bun:test';
import type { RecordingMetadata } from '@itc/domain';
import {
  analysisStateLabel,
  artifactSourceLabel,
  audioPreparationFailureCopy,
  canRetryAudioPreparation,
  conversationAnalysisStatusLabel,
  isAnalysisAudioPreparing,
  isAudioPreparationFailure
} from './analysis-state';

function recording(overrides: Partial<RecordingMetadata> = {}): RecordingMetadata {
  return {
    id: 'recording-1',
    startedAt: '2026-11-22T10:00:00.000Z',
    durationSeconds: 60,
    mimeType: 'audio/webm',
    byteLength: 1024,
    syncState: 'uploaded',
    analysisState: 'preparing',
    ...overrides
  };
}

test('pending audio preparation is shown as progress, not a terminal failure', () => {
  const pending = recording();
  expect(analysisStateLabel(pending)).toBe('Preparing audio');
  expect(conversationAnalysisStatusLabel(pending)).toBe('Sales analysis waits for audio');
  expect(isAnalysisAudioPreparing(pending)).toBe(true);
  expect(isAudioPreparationFailure(pending)).toBe(false);
  expect(canRetryAudioPreparation(pending)).toBe(false);
});

test('denoise failures offer audio preparation retry with the server message', () => {
  const failed = recording({
    analysisState: 'error',
    denoisedAnalysisAudio: {
      state: 'failed',
      source: 'server',
      errorCode: 'denoise_unavailable',
      errorMessage: 'Modal is temporarily unavailable.'
    }
  });
  expect(analysisStateLabel(failed)).toBe('Audio preparation failed');
  expect(conversationAnalysisStatusLabel(failed)).toBe('Sales analysis unavailable');
  expect(isAudioPreparationFailure(failed)).toBe(true);
  expect(canRetryAudioPreparation(failed)).toBe(true);
  expect(audioPreparationFailureCopy(failed)).toBe('Modal is temporarily unavailable.');
});

test('over-limit recordings keep the original playable without a false retry', () => {
  const tooLarge = recording({
    durationSeconds: 900,
    analysisState: 'error',
    denoisedAnalysisAudio: { state: 'failed', source: 'server', errorCode: 'audio_too_large' }
  });
  expect(canRetryAudioPreparation(tooLarge)).toBe(false);
  expect(audioPreparationFailureCopy(tooLarge)).toContain('10-minute analysis limit');

  const transportTooLarge = recording({
    analysisState: 'error',
    denoisedAnalysisAudio: { state: 'failed', source: 'server', errorCode: 'denoise_input_too_large' }
  });
  expect(isAudioPreparationFailure(transportTooLarge)).toBe(true);
  expect(canRetryAudioPreparation(transportTooLarge)).toBe(false);
  expect(audioPreparationFailureCopy(transportTooLarge)).toContain('transport limit');
});

test('transcription failures are not mistaken for audio preparation failures', () => {
  const failed = recording({
    analysisState: 'error',
    denoisedAnalysisAudio: {
      state: 'ready',
      source: 'server',
      syncState: 'uploaded',
      objectKey: 'analysis.ogg',
      sha256: 'a'.repeat(64),
      sampleRateHz: 48_000,
      durationSeconds: 60
    }
  });
  expect(analysisStateLabel(failed)).toBe('Transcription failed');
  expect(isAudioPreparationFailure(failed)).toBe(false);
  expect(canRetryAudioPreparation(failed)).toBe(false);
});

test('a complete artifact enables the denoised tab and reports its source', () => {
  const ready = recording({
    analysisState: 'ready',
    conversationAnalysisState: 'completed',
    denoisedAnalysisAudio: {
      state: 'ready',
      source: 'device',
      syncState: 'uploaded',
      objectKey: 'analysis.webm',
      sha256: 'b'.repeat(64),
      sampleRateHz: 48_000,
      durationSeconds: 60
    }
  });
  expect(artifactSourceLabel(ready)).toBe('Prepared on device');
  expect(conversationAnalysisStatusLabel(ready)).toBe('Sales analysis ready');
  expect(isAnalysisAudioPreparing(ready)).toBe(false);
});
