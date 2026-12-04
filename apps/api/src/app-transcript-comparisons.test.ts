import { expect, test } from 'bun:test';
import type { RecordingMetadata } from '@itc/domain';
import { createApp } from './app';
import { readManagerOrigin, type AdminAuthService } from './auth/admin-auth';
import { DemoRecordingRepository } from './repositories/demo-repository';
import type { ComparisonDocument, MongoTranscriptionComparisonRepository } from './repositories/mongo-transcription-comparison-repository';
import type { TranscriptionComparisonWorker } from './services/transcription-comparison-worker';

test('lists and starts comparisons only for admin sessions and finalized analysis audio', async () => {
  const recordings = new DemoRecordingRepository();
  const recording = {
    id: 'synthetic-recording', syncState: 'uploaded', storageDriver: 'local',
    denoisedAnalysisAudio: { state: 'ready', syncState: 'uploaded', sampleRateHz: 48_000,
      objectKey: 'synthetic-analysis', mimeType: 'audio/wav', sha256: 'synthetic-hash', durationSeconds: 1 }
  } as RecordingMetadata;
  recordings.getRecording = async (id) => id === recording.id ? recording : undefined;
  const comparisonId = 'a'.repeat(64);
  const comparison: ComparisonDocument = {
    _id: comparisonId, recordingId: recording.id, state: 'completed', createdAt: new Date(),
    artifact: { objectKey: 'synthetic-analysis', sha256: 'synthetic-hash', driver: 'local', mimeType: 'audio/wav', durationSeconds: 1 },
    runs: [{ provider: 'openai-file', model: 'gpt-transcribe', state: 'completed', results: {
      'turn-1': { state: 'text', text: 'Synthetic speech' },
      'turn-2': { state: 'failed', errorMessage: 'Synthetic provider failure' }
    } }]
  };
  const app = createApp({
    repository: recordings,
    adminAuth: { cookieSecure: false, getSession: async (token) => token === 'test-session' ? { id: 'primary' } : undefined } as AdminAuthService,
    transcriptComparisons: {
      list: async () => [comparison], get: async (_recordingId: string, id: string) => id === comparisonId ? comparison : null,
      enqueue: async () => comparison
    } as unknown as MongoTranscriptionComparisonRepository,
    comparisonWorker: { providers: () => [{ provider: 'openai-file', model: 'gpt-transcribe', configuration: 'test' }] } as TranscriptionComparisonWorker
  });
  const path = 'http://localhost/v1/recordings/synthetic-recording/transcript-comparisons';
  const headers = { cookie: 'itc_admin_session=test-session', origin: readManagerOrigin() ?? 'http://localhost' };
  expect((await app.handle(path)).status).toBe(401);
  const list = await app.handle(path, { headers });
  expect(await list.json()).toMatchObject({ availableProviders: ['openai-file'], comparisons: [{ id: comparisonId }] });
  const detail = await app.handle(`${path}/${comparisonId}`, { headers });
  expect(detail.status).toBe(200);
  expect(await detail.json()).toMatchObject({ runs: [{ results: {
    'turn-1': { state: 'text', text: 'Synthetic speech' },
    'turn-2': { state: 'failed', errorMessage: 'Synthetic provider failure' }
  } }] });
  expect((await app.handle(`/v1/recordings/other-recording/transcript-comparisons/${comparisonId}`, { headers })).status).toBe(404);
  expect((await app.handle(path, { method: 'POST', headers: { ...headers, origin: 'https://elsewhere.test' } })).status).toBe(403);
  expect((await app.handle(path, { method: 'POST', headers })).status).toBe(202);
  recording.denoisedAnalysisAudio = undefined;
  expect((await app.handle(path, { method: 'POST', headers })).status).toBe(409);
  expect(await (await app.handle(`${path}/${comparisonId}`, { headers })).json()).toMatchObject({ state: 'stale' });
});
