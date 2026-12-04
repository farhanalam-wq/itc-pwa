import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import type { StoredObjectMetadata } from './demo-repository';
import { DemoRecordingRepository } from './demo-repository';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');

function stored(objectKey: string, value: string, mimeType = 'audio/webm'): StoredObjectMetadata {
  return {
    driver: 'local',
    objectKey,
    byteLength: value.length,
    mimeType,
    sha256: hash(value)
  };
}

async function uploadedRecording(repository: DemoRecordingRepository, id: string) {
  await repository.createVisit({ id: `visit-${id}`, consentRecordedAt: '2026-11-22T10:00:00.000Z' });
  await repository.createRecording(`visit-${id}`, {
    id,
    startedAt: '2026-11-22T10:00:00.000Z',
    durationSeconds: 1,
    mimeType: 'audio/webm',
    byteLength: 4
  });
  await repository.completeRecording(id, stored(`${id}.webm`, 'raw!'));
}

test('server artifacts win over late device uploads', async () => {
  const repository = new DemoRecordingRepository();
  await uploadedRecording(repository, 'server-recording');

  expect(await repository.beginServerDenoise('server-recording')).toMatchObject({
    denoisedAnalysisAudio: { state: 'queued', source: 'server' }
  });
  const completed = await repository.completeServerDenoisedAnalysisAudio(
    'server-recording',
    stored('server-recording.analysis.ogg', 'denoised', 'audio/ogg'),
    { durationSeconds: 1, sampleRateHz: 48_000, model: 'DeepFilterNet3', modelVersion: 'test' }
  );
  expect(completed?.denoisedAnalysisAudio).toMatchObject({
    state: 'ready',
    source: 'server',
    syncState: 'uploaded',
    objectKey: 'server-recording.analysis.ogg'
  });

  const lateDevice = await repository.completeDenoisedAnalysisAudio(
    'server-recording',
    stored('server-recording.device.webm', 'device')
  );
  expect(lateDevice).toBeUndefined();
  expect((await repository.getRecording('server-recording'))?.denoisedAnalysisAudio?.objectKey)
    .toBe('server-recording.analysis.ogg');
});

test('a complete device artifact is not replaced by server denoising', async () => {
  const repository = new DemoRecordingRepository();
  await repository.createVisit({ id: 'visit-device', consentRecordedAt: '2026-11-22T10:00:00.000Z' });
  await repository.createRecording('visit-device', {
    id: 'device-recording',
    startedAt: '2026-11-22T10:00:00.000Z',
    durationSeconds: 1,
    mimeType: 'audio/webm',
    byteLength: 4,
    denoisedAnalysisAudio: {
      state: 'ready',
      source: 'device',
      mimeType: 'audio/webm',
      byteLength: 7,
      sha256: hash('device!'),
      sampleRateHz: 48_000,
      durationSeconds: 1,
      model: 'DeepFilterNet3',
      modelVersion: 'test'
    }
  });
  await repository.completeRecording('device-recording', stored('device-recording.webm', 'raw!'));
  const deviceStored = stored('device-recording.analysis.webm', 'device!');
  expect((await repository.completeDenoisedAnalysisAudio('device-recording', deviceStored))?.denoisedAnalysisAudio)
    .toMatchObject({ state: 'ready', source: 'device', syncState: 'uploaded' });

  expect(await repository.beginServerDenoise('device-recording')).toMatchObject({
    denoisedAnalysisAudio: { state: 'ready', source: 'device' }
  });
  const serverOverwrite = await repository.completeServerDenoisedAnalysisAudio(
    'device-recording',
    stored('device-recording.analysis.ogg', 'denoised', 'audio/ogg'),
    { durationSeconds: 1, sampleRateHz: 48_000, model: 'DeepFilterNet3', modelVersion: 'test' }
  );
  expect(serverOverwrite).toBeUndefined();
});

test('analysis state transitions follow the preparation graph and are idempotent', async () => {
  const repository = new DemoRecordingRepository();
  await uploadedRecording(repository, 'transition-recording');

  for (const next of ['preparing', 'denoising', 'transcribing', 'ready'] as const) {
    expect(await repository.transitionAnalysisState('transition-recording', next)).toBe(true);
  }
  expect(await repository.transitionAnalysisState('transition-recording', 'ready')).toBe(true);
  expect(await repository.transitionAnalysisState('transition-recording', 'denoising')).toBe(false);
  expect((await repository.getRecording('transition-recording'))?.analysisState).toBe('ready');

  // A retry can restart preparation from a terminal error.
  expect(await repository.transitionAnalysisState('transition-recording', 'preparing')).toBe(true);
});
