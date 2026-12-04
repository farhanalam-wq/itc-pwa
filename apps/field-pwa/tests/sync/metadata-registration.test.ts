import { afterEach, expect, test } from 'bun:test';
import type { ApiClient } from '@itc/api-client';
import type { LocalRecording } from '../../src/storage/indexed-db';
import { recordingStore } from '../../src/storage/recording-store';
import { registerFinalizedMetadata } from '../../src/sync/metadata-registration';

const originalMethods = {
  get: recordingStore.get,
  setMetadataRegistrationState: recordingStore.setMetadataRegistrationState
};

afterEach(() => {
  Object.assign(recordingStore, originalMethods);
});

function recording(overrides: Partial<LocalRecording> = {}): LocalRecording {
  return {
    id: 'recording-1',
    visitId: 'visit-1',
    startedAt: new Date().toISOString(),
    durationSeconds: 15,
    mimeType: 'audio/webm;codecs=opus',
    byteLength: 4,
    syncState: 'queued',
    analysisState: 'not_started',
    denoisedAudioState: 'not_started',
    fileName: 'recording-1.webm',
    localState: 'ready',
    consentRecordedAt: new Date().toISOString(),
    metadataRegistrationState: 'queued',
    updatedAt: new Date().toISOString(),
    uploadAttempts: 0,
    ...overrides
  };
}

function client(onRecording: (payload: Record<string, unknown>) => void): ApiClient {
  return {
    async createVisit() {
      return { id: 'visit-1', consentRecordedAt: '2026-11-22T10:00:00.000Z', createdAt: '2026-11-22T10:00:00.000Z', recordingIds: [] };
    },
    async createVisitRecording(_visitId: string, payload: Record<string, unknown>) {
      onRecording(payload);
      return { id: 'recording-1' };
    }
  } as unknown as ApiClient;
}

test('registration omits the artifact when device denoising is off', async () => {
  let payload: Record<string, unknown> | undefined;
  Object.assign(recordingStore, {
    get: async () => recording(),
    setMetadataRegistrationState: async () => undefined
  });

  await registerFinalizedMetadata('recording-1', client((value) => { payload = value; }));

  expect(payload).toBeDefined();
  expect(payload?.denoisedAnalysisAudio).toBeUndefined();
});

test('registration keeps a device failure diagnostic but does not block metadata', async () => {
  let payload: Record<string, unknown> | undefined;
  Object.assign(recordingStore, {
    get: async () => recording({
      denoisedAudioState: 'failed',
      denoisedAudioErrorCode: 'denoiser_overloaded'
    }),
    setMetadataRegistrationState: async () => undefined
  });

  await registerFinalizedMetadata('recording-1', client((value) => { payload = value; }));

  expect(payload?.denoisedAnalysisAudio).toMatchObject({
    state: 'failed',
    errorCode: 'denoiser_overloaded'
  });
});
