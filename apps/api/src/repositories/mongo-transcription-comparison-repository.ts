import { createHash, randomUUID } from 'node:crypto';
import type { StorageDriver, TranscriptionComparison, TranscriptionComparisonProvider, TranscriptionComparisonRun } from '@itc/domain';
import { MongoServerError, type Collection, type Db } from 'mongodb';
import { TRANSCRIPTION_CLIP_VERSION } from '../services/diarization-audio';
import type { TranscriptionClipManifest, TranscriptionJob } from './mongo-transcription-repository';

export interface ComparisonArtifact {
  objectKey: string;
  sha256: string;
  mimeType: string;
  driver: StorageDriver;
  durationSeconds: number;
}

type RunDefinition = Pick<TranscriptionComparisonRun, 'provider' | 'model'> & { configuration: string };
export type ComparisonDocument = Omit<TranscriptionComparison, 'id' | 'createdAt' | 'clips'> & {
  _id: string;
  createdAt: Date;
  artifact: ComparisonArtifact;
  manifest?: TranscriptionClipManifest;
  diarization?: TranscriptionJob['diarization'];
  lease?: { token: string; expiresAt: Date };
};

export function publicComparison(job: ComparisonDocument): TranscriptionComparison {
  return {
    id: job._id, recordingId: job.recordingId, state: job.state,
    createdAt: job.createdAt.toISOString(), clips: job.manifest?.clips,
    runs: job.runs, errorMessage: job.errorMessage, retryable: job.retryable
  };
}

export class MongoTranscriptionComparisonRepository {
  private readonly jobs: Collection<ComparisonDocument>;

  constructor(database: Db, private readonly leaseMs = 60_000) {
    this.jobs = database.collection<ComparisonDocument>('transcription_comparisons');
  }

  async initialize() {
    await this.jobs.createIndexes([
      { key: { recordingId: 1, createdAt: -1 }, name: 'comparison_recording' },
      { key: { state: 1, 'lease.expiresAt': 1, createdAt: 1 }, name: 'comparison_queue' }
    ]);
  }

  async enqueue(recordingId: string, artifact: ComparisonArtifact, providers: RunDefinition[]) {
    const runs = [...providers].sort((a, b) => a.provider.localeCompare(b.provider));
    const id = createHash('sha256').update(JSON.stringify([
      recordingId, artifact.objectKey, artifact.sha256, TRANSCRIPTION_CLIP_VERSION,
      runs.map(({ provider, model, configuration }) => [provider, model, configuration])
    ])).digest('hex');
    const comparison: ComparisonDocument = {
      _id: id, recordingId, artifact, createdAt: new Date(), state: 'queued',
      runs: runs.map(({ provider, model }) => ({ provider, model, state: 'queued', results: {} }))
    };
    try {
      await this.jobs.updateOne({ _id: id }, { $setOnInsert: comparison }, { upsert: true });
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
    }
    const job = await this.get(recordingId, id);
    if (!job) throw new Error('The transcription comparison no longer exists.');
    return job;
  }

  get(recordingId: string, id: string) {
    return this.jobs.findOne({ _id: id, recordingId });
  }

  list(recordingId: string) {
    return this.jobs.find({ recordingId })
      .project<Pick<ComparisonDocument, '_id' | 'state' | 'createdAt'>>({ state: 1, createdAt: 1 })
      .sort({ createdAt: -1 }).limit(10).toArray();
  }

  claimNext(now = new Date()) {
    return this.jobs.findOneAndUpdate({
      $or: [{ state: 'queued' }, { state: 'processing', 'lease.expiresAt': { $lte: now } }]
    }, {
      $set: { state: 'processing', lease: { token: randomUUID(), expiresAt: new Date(now.getTime() + this.leaseMs) } }
    }, { sort: { createdAt: 1 }, returnDocument: 'after' });
  }

  async checkpoint(id: string, token: string, fields: Partial<Pick<ComparisonDocument, 'manifest' | 'diarization' | 'runs'>>, now = new Date()) {
    const updated = await this.jobs.updateOne({
      _id: id, state: 'processing', 'lease.token': token, 'lease.expiresAt': { $gt: now }
    }, {
      $set: { ...fields, 'lease.expiresAt': new Date(now.getTime() + this.leaseMs) }
    });
    return updated.matchedCount === 1;
  }

  async finish(id: string, token: string, state: 'completed' | 'failed' | 'stale', failure?: { message: string; retryable: boolean }, now = new Date()) {
    await this.jobs.updateOne({
      _id: id, state: 'processing', 'lease.token': token, 'lease.expiresAt': { $gt: now }
    }, {
      $set: { state, ...(failure ? { errorMessage: failure.message, retryable: failure.retryable } : {}) },
      $unset: { lease: '', ...(state === 'failed' && failure?.retryable ? {} : { diarization: '' }) }
    });
  }

  retry(recordingId: string, id: string, provider: TranscriptionComparisonProvider) {
    return this.jobs.findOneAndUpdate({
      _id: id, recordingId,
      $or: [
        { state: 'failed', retryable: true, 'runs.provider': provider },
        { state: 'completed', runs: { $elemMatch: { provider, state: { $in: ['failed', 'partial'] }, retryable: true } } }
      ]
    }, {
      $set: { state: 'queued', 'runs.$[selected].state': 'queued' },
      $unset: { errorMessage: '', retryable: '', 'runs.$[selected].retryable': '', 'runs.$[selected].errorMessage': '' }
    }, { arrayFilters: [{ 'selected.provider': provider }], returnDocument: 'after' });
  }

  async deleteRecording(recordingId: string) {
    await this.jobs.deleteMany({ recordingId });
  }
}
