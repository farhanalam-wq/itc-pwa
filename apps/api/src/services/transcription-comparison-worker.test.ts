import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { RecordingMetadata } from '@itc/domain';
import { GeminiMissingFinalError } from '../prototypes/gemini-live-transcription';
import type { ComparisonDocument, MongoTranscriptionComparisonRepository } from '../repositories/mongo-transcription-comparison-repository';
import { BYTES_PER_MS, TRANSCRIPTION_CLIP_VERSION } from './diarization-audio';
import { TranscriptionComparisonWorker } from './transcription-comparison-worker';

test('Gemini saves results after missing finals and only retries unfinished clips', async () => {
  const pcm = new Uint8Array(500 * BYTES_PER_MS);
  const clips = Array.from({ length: 5 }, (_, index) => {
    pcm[index * 100 * BYTES_PER_MS] = index + 1;
    return { id: `turn-${index + 1}`, startMs: index * 100, endMs: (index + 1) * 100, speaker: 'Speaker 1', overlapsSpeech: false };
  });
  const sha256 = createHash('sha256').update(pcm).digest('hex');
  const artifact = { driver: 'local', objectKey: 'synthetic.wav', sha256, mimeType: 'audio/wav', durationSeconds: 0.5 } as const;
  const recording: RecordingMetadata = {
    id: 'synthetic', startedAt: '2026-12-04T00:00:00.000Z', durationSeconds: 0.5, mimeType: 'audio/wav',
    byteLength: pcm.length, syncState: 'uploaded', storageDriver: 'local', analysisState: 'ready',
    denoisedAnalysisAudio: { ...artifact, state: 'ready', syncState: 'uploaded', sampleRateHz: 48_000 }
  };
  const job: ComparisonDocument = {
    _id: 'synthetic-job', recordingId: recording.id, state: 'processing', createdAt: new Date(), artifact,
    lease: { token: 'synthetic-lease', expiresAt: new Date(Date.now() + 60_000) },
    runs: [{ provider: 'gemini-live', model: 'gemini-3.5-transcribe-live', state: 'queued', results: {} }]
  };
  const comparisons: Pick<MongoTranscriptionComparisonRepository, 'claimNext' | 'checkpoint' | 'finish'> = {
    claimNext: async () => structuredClone(job),
    checkpoint: async (_id, _token, fields) => { Object.assign(job, structuredClone(fields)); return true; },
    finish: async (_id, _token, state) => { job.state = state; }
  };
  const calls: number[] = [];
  let missingClips = new Set([2, 4]);
  const worker = new TranscriptionComparisonWorker(
    comparisons as MongoTranscriptionComparisonRepository, { getRecording: async () => recording }, { get: async () => undefined },
    { readFinal: async () => pcm },
    { prepareClips: async () => ({ pcm, clips, progress: {}, clipManifest: { version: TRANSCRIPTION_CLIP_VERSION, audioSha256: sha256, clips } }) },
    { transcribe: async () => { throw new Error('File transcriber should not run in this test.'); } },
    async (audio) => {
      const id = audio[0]!;
      calls.push(id);
      if (missingClips.has(id)) throw new GeminiMissingFinalError();
      return `Synthetic clip ${id}`;
    }
  );
  const signal = new AbortController().signal;
  expect(await worker.runNext(signal)).toBe(true);
  expect(calls).toEqual([1, 2, 3, 4, 5]);
  expect(job.runs[0]).toMatchObject({ state: 'partial', retryable: true, results: {
    'turn-2': { state: 'failed', errorMessage: 'Gemini Live did not return a final transcript for this clip.' },
    'turn-4': { state: 'failed' }, 'turn-5': { state: 'text', text: 'Synthetic clip 5' }
  } });

  missingClips = new Set();
  Object.assign(job.runs[0]!, { state: 'queued', retryable: undefined, errorMessage: undefined });
  expect(await worker.runNext(signal)).toBe(true);
  expect(calls).toEqual([1, 2, 3, 4, 5, 2, 4]);
  expect(job.runs[0]).toMatchObject({ state: 'completed', results: {
    'turn-2': { state: 'text', text: 'Synthetic clip 2' }, 'turn-4': { state: 'text', text: 'Synthetic clip 4' }
  } });
});
