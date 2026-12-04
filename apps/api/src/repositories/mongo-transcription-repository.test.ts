import { expect, test } from 'bun:test';
import type { Db } from 'mongodb';
import { MongoTranscriptionRepository } from './mongo-transcription-repository';

interface Call {
  filter: Record<string, unknown>;
  update: Record<string, unknown>;
  options?: Record<string, unknown>;
}

function document(overrides: Record<string, unknown> = {}) {
  return {
    _id: 'mongo-id',
    recordingId: 'recording-1',
    state: 'processing',
    provider: 'openai',
    model: 'gpt-transcribe',
    stage: 'denoising',
    attempts: 2,
    createdAt: new Date('2026-11-22T10:00:00.000Z'),
    updatedAt: new Date('2026-11-22T10:01:00.000Z'),
    processingStartedAt: new Date('2026-11-22T10:00:30.000Z'),
    ...overrides
  };
}

function repository(result: unknown = null) {
  const calls: Call[] = [];
  const collection = {
    async findOneAndUpdate(filter: Record<string, unknown>, update: Record<string, unknown>, options?: Record<string, unknown>) {
      calls.push({ filter, update, options });
      return result;
    },
    async findOne() {
      return result;
    }
  };
  const database = { collection: () => collection } as unknown as Db;
  return { repository: new MongoTranscriptionRepository(database, 60_000), calls };
}

test('claimNext only takes due retries or expired leases', async () => {
  const { repository: jobs, calls } = repository();
  const now = new Date('2026-11-22T10:05:00.000Z');

  expect(await jobs.claimNext(undefined, now)).toBeUndefined();

  const [claim] = calls;
  expect(claim!.filter).toEqual({
    $or: [
      { state: 'queued', $or: [{ nextAttemptAt: { $exists: false } }, { nextAttemptAt: { $lte: now } }] },
      { state: 'processing', processingStartedAt: { $lt: new Date('2026-11-22T10:04:00.000Z') } }
    ]
  });
  expect(claim!.update).toMatchObject({
    $set: { state: 'processing', mode: 'diarized', processingStartedAt: now, updatedAt: now },
    $inc: { attempts: 1 },
    $unset: { nextAttemptAt: '' }
  });
  expect(claim!.options).toMatchObject({ sort: { createdAt: 1 }, returnDocument: 'after' });
});

test('claimNext can target a single recording and returns ISO timestamps', async () => {
  const { repository: jobs, calls } = repository(document({ nextAttemptAt: new Date('2026-11-22T10:00:00.000Z') }));

  const claimed = await jobs.claimNext('recording-1', new Date('2026-11-22T10:05:00.000Z'));

  expect(calls[0]!.filter.recordingId).toBe('recording-1');
  expect(claimed).toMatchObject({
    recordingId: 'recording-1',
    state: 'processing',
    stage: 'denoising',
    attempts: 2,
    createdAt: '2026-11-22T10:00:00.000Z',
    updatedAt: '2026-11-22T10:01:00.000Z',
    processingStartedAt: '2026-11-22T10:00:30.000Z',
    nextAttemptAt: '2026-11-22T10:00:00.000Z'
  });
});

test.each([false, true])('scheduleRetry requeues with backoff and clears a finished Modal job ID: %s', async (clearDenoiseJobId) => {
  const { repository: jobs, calls } = repository(document({ state: 'queued', nextAttemptAt: new Date('2026-11-22T10:05:30.000Z') }));
  const nextAttemptAt = new Date('2026-11-22T10:05:30.000Z');

  const retried = await jobs.scheduleRetry({
    recordingId: 'recording-1',
    attempt: 2,
    errorCode: 'denoise_timeout',
    errorMessage: 'Modal was slow.',
    stage: 'denoising',
    nextAttemptAt,
    clearDenoiseJobId,
    now: new Date('2026-11-22T10:05:00.000Z')
  });

  expect(calls[0]!.filter).toEqual({ recordingId: 'recording-1', state: 'processing', attempts: 2 });
  expect(calls[0]!.update).toMatchObject({
    $set: {
      state: 'queued',
      errorCode: 'denoise_timeout',
      retryable: true,
      nextAttemptAt,
      stage: 'denoising',
      lastErrorStage: 'denoising'
    },
    $unset: { processingStartedAt: '' }
  });
  expect(calls[0]!.update?.$unset).toEqual(clearDenoiseJobId
    ? { processingStartedAt: '', denoiseJobId: '' }
    : { processingStartedAt: '' });
  expect(retried?.nextAttemptAt).toBe('2026-11-22T10:05:30.000Z');
});

test('requeueForPreparation clears the terminal error and any stale denoise binding', async () => {
  const { repository: jobs, calls } = repository(document({ state: 'queued', stage: 'preparing', attempts: 0 }));

  await jobs.requeueForPreparation('recording-1');

  expect(calls[0]!.filter).toEqual({ recordingId: 'recording-1', state: { $ne: 'processing' } });
  expect(calls[0]!.update).toMatchObject({
    $set: { state: 'queued', mode: 'diarized', stage: 'preparing', attempts: 0 },
    $unset: expect.objectContaining({
      nextAttemptAt: '',
      errorCode: '',
      retryable: '',
      denoiseJobId: '',
      analysisAudioObjectKey: ''
    })
  });
});
