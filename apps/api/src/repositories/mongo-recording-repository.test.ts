import { expect, test } from 'bun:test';
import type { Db } from 'mongodb';
import { MongoRecordingRepository } from './mongo-recording-repository';

interface Call {
  collection: string;
  operation: string;
  args: unknown[];
}

function fakeDatabase(options: {
  updated?: number;
  aggregateRows?: unknown[];
  found?: unknown;
} = {}) {
  const calls: Call[] = [];
  const collection = (name: string) => ({
    async updateOne(...args: unknown[]) {
      calls.push({ collection: name, operation: 'updateOne', args });
      return { matchedCount: options.updated ?? 0, modifiedCount: options.updated ?? 0 };
    },
    async findOne(...args: unknown[]) {
      calls.push({ collection: name, operation: 'findOne', args });
      return options.found ?? null;
    },
    aggregate(...args: unknown[]) {
      calls.push({ collection: name, operation: 'aggregate', args });
      return { async toArray() { return options.aggregateRows ?? []; } };
    }
  });
  return { repository: new MongoRecordingRepository({ collection } as unknown as Db), calls };
}

function stored() {
  return {
    driver: 'local' as const,
    objectKey: 'recordings/recording-1.analysis.ogg',
    byteLength: 12,
    mimeType: 'audio/ogg',
    sha256: 'c'.repeat(64)
  };
}

test('a server artifact never replaces a complete device artifact', async () => {
  const { repository, calls } = fakeDatabase({ updated: 0 });

  const result = await repository.completeServerDenoisedAnalysisAudio('recording-1', stored(), {
    durationSeconds: 60,
    sampleRateHz: 48_000,
    model: 'DeepFilterNet3',
    modelVersion: '0.5.6'
  });

  expect(result).toBeUndefined();
  const [update] = calls;
  expect(update!.args[0]).toMatchObject({
    id: 'recording-1',
    syncState: 'uploaded',
    $or: [
      { 'denoisedAnalysisAudio.source': 'server' },
      { 'denoisedAnalysisAudio.state': { $ne: 'ready' } },
      { 'denoisedAnalysisAudio.syncState': { $ne: 'uploaded' } }
    ]
  });
  // A failed CAS must not fall through to a read or a second write.
  expect(calls.map((call) => call.operation)).toEqual(['updateOne']);
});

test('a successful server artifact CAS returns the stored recording', async () => {
  const { repository, calls } = fakeDatabase({
    updated: 1,
    found: {
      _id: 'mongo-id',
      visitId: 'visit-1',
      id: 'recording-1',
      startedAt: '2026-11-22T10:00:00.000Z',
      durationSeconds: 60,
      mimeType: 'audio/webm',
      byteLength: 1024,
      syncState: 'uploaded',
      analysisState: 'denoising',
      denoisedAnalysisAudio: {
        state: 'ready',
        source: 'server',
        syncState: 'uploaded',
        ...stored()
      }
    }
  });

  const result = await repository.completeServerDenoisedAnalysisAudio('recording-1', stored(), {
    durationSeconds: 60,
    sampleRateHz: 48_000,
    model: 'DeepFilterNet3',
    modelVersion: '0.5.6'
  });

  expect(result?.denoisedAnalysisAudio).toMatchObject({ state: 'ready', source: 'server' });
  expect(calls[0]!.args[1]).toEqual({
    $set: {
      denoisedAnalysisAudio: {
        state: 'ready',
        source: 'server',
        syncState: 'uploaded',
        objectKey: stored().objectKey,
        sha256: stored().sha256,
        sampleRateHz: 48_000,
        durationSeconds: 60,
        byteLength: stored().byteLength,
        mimeType: stored().mimeType,
        model: 'DeepFilterNet3',
        modelVersion: '0.5.6',
        updatedAt: expect.any(String)
      }
    }
  });
  // visitId stays internal to the Mongo document.
  expect(result).not.toHaveProperty('visitId');
});

test('converts legacy Mongo denoising timestamps to ISO strings on read', async () => {
  const updatedAt = new Date('2026-12-04T00:00:00.000Z');
  const { repository } = fakeDatabase({ found: {
    id: 'recording-1',
    denoisedAnalysisAudio: { state: 'failed', source: 'server', updatedAt }
  } });

  expect((await repository.getRecording('recording-1'))?.denoisedAnalysisAudio?.updatedAt)
    .toBe(updatedAt.toISOString());
});

test('finds uploaded recordings that have no pipeline job', async () => {
  const { repository, calls } = fakeDatabase({
    aggregateRows: [{ id: 'recording-1' }, { id: 'recording-2' }]
  });

  const ids = await repository.findRecordingsWithoutPipelineJob(25);

  expect(ids).toEqual(['recording-1', 'recording-2']);
  expect(calls[0]!.collection).toBe('recordings');
  expect(calls[0]!.args[0]).toEqual([
    { $match: { syncState: 'uploaded', objectKey: { $type: 'string' } } },
    { $lookup: { from: 'transcription_jobs', localField: 'id', foreignField: 'recordingId', as: 'jobs' } },
    { $match: { 'jobs.0': { $exists: false } } },
    { $limit: 25 },
    { $project: { _id: 0, id: 1 } }
  ]);
});

test('analysis state transitions are idempotent and graph-checked', async () => {
  const accepted = fakeDatabase({ updated: 1 });
  expect(await accepted.repository.transitionAnalysisState('recording-1', 'preparing')).toBe(true);
  expect(accepted.calls[0]!.args[0]).toEqual({
    id: 'recording-1',
    $or: [{ analysisState: { $in: ['not_started', 'ready', 'error'] } }, { analysisState: 'preparing' }]
  });

  const rejected = fakeDatabase({ updated: 0 });
  expect(await rejected.repository.transitionAnalysisState('recording-1', 'denoising')).toBe(false);
  expect(rejected.calls[0]!.args[0]).toMatchObject({
    $or: [{ analysisState: { $in: ['preparing'] } }, { analysisState: 'denoising' }]
  });
});
