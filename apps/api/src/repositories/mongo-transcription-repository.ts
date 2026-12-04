import type { RecordingTranscriptTurn } from '@itc/domain';
import type { Collection, Db, Document, WithId } from 'mongodb';

export type TranscriptionJobState = 'queued' | 'processing' | 'completed' | 'failed';

export interface TranscriptionClipManifest {
  version: string;
  audioSha256: string;
  diarizer?: { model: string; revision?: string };
  clips: Omit<RecordingTranscriptTurn, 'text'>[];
}

export interface TranscriptionJob {
  recordingId: string;
  state: TranscriptionJobState;
  provider: 'openai';
  model: string;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  processingStartedAt?: string;
  completedAt?: string;
  transcriptText?: string;
  turns?: RecordingTranscriptTurn[];
  diarizer?: { model: string; revision?: string };
  clipManifest?: TranscriptionClipManifest;
  mode?: 'diarized';
  stage?: 'preparing' | 'denoising' | 'diarizing' | 'transcribing';
  analysisAudioSource?: 'device' | 'server';
  denoiseJobId?: string;
  denoiseModel?: string;
  denoiseModelVersion?: string;
  denoiseStartedAt?: string;
  denoiseCompletedAt?: string;
  nextAttemptAt?: string;
  lastErrorStage?: 'preparing' | 'denoising' | 'diarizing' | 'transcribing';
  diarization?: {
    modalJobId?: string;
    audioSha256?: string;
    diarizer?: { model: string; revision?: string };
    clips?: (Omit<RecordingTranscriptTurn, 'text'> & { text?: string; languageCodes?: string[] })[];
  };
  languageCodes?: string[];
  errorCode?: string;
  errorMessage?: string;
  retryable?: boolean;
  providerRequestId?: string;
  analysisAudioObjectKey?: string;
  analysisAudioSha256?: string;
}

export interface TranscriptionJobRepository {
  enqueue(recordingId: string, model?: string, mode?: 'diarized', artifact?: { objectKey: string; sha256: string }): Promise<TranscriptionJob>;
  reprocess(recordingId: string, artifact?: { objectKey: string; sha256: string }): Promise<TranscriptionJob | undefined>;
  requeueForPreparation(recordingId: string): Promise<TranscriptionJob | undefined>;
  checkpoint(recordingId: string, attempt: number, update: Partial<Pick<TranscriptionJob,
    | 'stage'
    | 'diarization'
    | 'analysisAudioObjectKey'
    | 'analysisAudioSha256'
    | 'analysisAudioSource'
    | 'denoiseJobId'
    | 'denoiseModel'
    | 'denoiseModelVersion'
    | 'denoiseStartedAt'
    | 'denoiseCompletedAt'
    | 'lastErrorStage'
  >>): Promise<boolean>;
  retry(recordingId: string): Promise<TranscriptionJob | undefined>;
  scheduleRetry(input: {
    recordingId: string;
    attempt: number;
    errorCode: string;
    errorMessage: string;
    stage?: TranscriptionJob['stage'];
    nextAttemptAt: Date;
    clearDenoiseJobId?: boolean;
    now?: Date;
  }): Promise<TranscriptionJob | undefined>;
  get(recordingId: string): Promise<TranscriptionJob | undefined>;
  delete(recordingId: string): Promise<void>;
  claimNext(recordingId?: string, now?: Date): Promise<TranscriptionJob | undefined>;
  markCompleted(input: {
    recordingId: string;
    attempt: number;
    transcriptText: string;
    turns?: RecordingTranscriptTurn[];
    diarizer?: { model: string; revision?: string };
    clipManifest?: TranscriptionClipManifest;
    languageCodes: string[];
    model: string;
    now?: Date;
  }): Promise<TranscriptionJob | undefined>;
  markFailed(input: {
    recordingId: string;
    attempt: number;
    errorCode: string;
    errorMessage: string;
    retryable: boolean;
    now?: Date;
  }): Promise<TranscriptionJob | undefined>;
}

interface TranscriptionJobDocument extends Omit<TranscriptionJob, 'createdAt' | 'updatedAt' | 'processingStartedAt' | 'completedAt' | 'nextAttemptAt'>, Document {
  createdAt: Date;
  updatedAt: Date;
  processingStartedAt?: Date;
  completedAt?: Date;
  nextAttemptAt?: Date;
}

function jobValue(document: WithId<TranscriptionJobDocument>): TranscriptionJob {
  const { _id: _ignored, ...job } = document;
  return {
    ...job,
    createdAt: document.createdAt.toISOString(),
    updatedAt: document.updatedAt.toISOString(),
    processingStartedAt: document.processingStartedAt?.toISOString(),
    completedAt: document.completedAt?.toISOString(),
    nextAttemptAt: document.nextAttemptAt?.toISOString()
  };
}

/** Durable transcript/job storage. Audio bytes remain exclusively in object storage. */
export class MongoTranscriptionRepository {
  private readonly jobs: Collection<TranscriptionJobDocument>;

  constructor(database: Db, private readonly leaseMs = 10 * 60_000) {
    this.jobs = database.collection<TranscriptionJobDocument>('transcription_jobs');
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.jobs.createIndex({ recordingId: 1 }, { unique: true, name: 'transcription_recording_unique' }),
      this.jobs.createIndex({ state: 1, createdAt: 1 }, { name: 'transcription_queue_order' }),
      this.jobs.createIndex({ state: 1, processingStartedAt: 1 }, { name: 'transcription_expired_lease' }),
      this.jobs.createIndex({ state: 1, nextAttemptAt: 1 }, { name: 'transcription_retry_order' })
    ]);
  }

  /** Creates the durable queue entry once. Repeated calls leave completed jobs untouched. */
  async enqueue(
    recordingId: string,
    model = 'gpt-transcribe',
    mode?: 'diarized',
    artifact?: { objectKey: string; sha256: string }
  ): Promise<TranscriptionJob> {
    const now = new Date();
    await this.jobs.updateOne(
      { recordingId },
      {
        $setOnInsert: {
          recordingId,
          state: 'queued',
          provider: 'openai',
          model,
          ...(mode ? { mode } : {}),
          stage: 'preparing',
          ...(artifact ? { analysisAudioObjectKey: artifact.objectKey, analysisAudioSha256: artifact.sha256 } : {}),
          attempts: 0,
          createdAt: now,
          updatedAt: now
        }
      },
      { upsert: true }
    );
    const job = await this.get(recordingId);
    if (!job) throw new Error('The transcription job could not be created.');
    if (artifact && (job.analysisAudioObjectKey !== artifact.objectKey || job.analysisAudioSha256 !== artifact.sha256)) {
      throw new Error('A transcription job is already bound to a different denoised analysis audio artifact.');
    }
    return job;
  }

  async reprocess(recordingId: string, _artifact?: { objectKey: string; sha256: string }): Promise<TranscriptionJob | undefined> {
    const updated = await this.jobs.findOneAndUpdate(
      { recordingId, state: { $in: ['completed', 'failed'] } },
      {
        $set: { state: 'queued', mode: 'diarized', stage: 'preparing', attempts: 0, updatedAt: new Date() },
        $unset: {
          diarization: '', errorCode: '', errorMessage: '', retryable: '', processingStartedAt: '',
          completedAt: '', transcriptText: '', turns: '', diarizer: '', clipManifest: '', languageCodes: '',
          nextAttemptAt: '', lastErrorStage: '', denoiseJobId: '', denoiseModel: '', denoiseModelVersion: '',
          denoiseStartedAt: '', denoiseCompletedAt: '',
          analysisAudioObjectKey: '', analysisAudioSha256: '', analysisAudioSource: ''
        }
      },
      { returnDocument: 'after' }
    );
    return updated ? jobValue(updated) : undefined;
  }

  /** Resets any failed/queued job so the worker re-prepares the analysis audio. */
  async requeueForPreparation(recordingId: string): Promise<TranscriptionJob | undefined> {
    const updated = await this.jobs.findOneAndUpdate(
      { recordingId, state: { $ne: 'processing' } },
      {
        $set: { state: 'queued', mode: 'diarized', stage: 'preparing', attempts: 0, updatedAt: new Date() },
        $unset: {
          diarization: '', errorCode: '', errorMessage: '', retryable: '', processingStartedAt: '',
          completedAt: '', clipManifest: '', nextAttemptAt: '', lastErrorStage: '', denoiseJobId: '', denoiseModel: '',
          denoiseModelVersion: '', denoiseStartedAt: '', denoiseCompletedAt: '',
          analysisAudioObjectKey: '', analysisAudioSha256: '', analysisAudioSource: ''
        }
      },
      { returnDocument: 'after' }
    );
    return updated ? jobValue(updated) : undefined;
  }

  async checkpoint(
    recordingId: string,
    attempt: number,
    update: Partial<Pick<TranscriptionJob,
      | 'stage'
      | 'diarization'
      | 'analysisAudioObjectKey'
      | 'analysisAudioSha256'
      | 'analysisAudioSource'
      | 'denoiseJobId'
      | 'denoiseModel'
      | 'denoiseModelVersion'
      | 'denoiseStartedAt'
      | 'denoiseCompletedAt'
      | 'lastErrorStage'
    >>
  ): Promise<boolean> {
    const now = new Date();
    const result = await this.jobs.updateOne(
      { recordingId, state: 'processing', attempts: attempt },
      { $set: { ...update, processingStartedAt: now, updatedAt: now } }
    );
    return result.matchedCount === 1;
  }

  /** Explicitly requeues a failed job; completed and actively leased jobs remain unchanged. */
  async retry(recordingId: string): Promise<TranscriptionJob | undefined> {
    await this.jobs.updateOne(
      { recordingId, state: 'failed', retryable: true },
      {
        $set: { state: 'queued', stage: 'preparing', attempts: 0, updatedAt: new Date() },
        $unset: {
          errorCode: '', errorMessage: '', retryable: '', processingStartedAt: '',
          nextAttemptAt: '', lastErrorStage: '', denoiseJobId: '', denoiseModel: '',
          denoiseModelVersion: '', denoiseStartedAt: '', denoiseCompletedAt: ''
        }
      }
    );
    return this.get(recordingId);
  }

  /** Requeues a transiently failed job after a backoff without marking it terminal. */
  async scheduleRetry(input: {
    recordingId: string;
    attempt: number;
    errorCode: string;
    errorMessage: string;
    stage?: TranscriptionJob['stage'];
    nextAttemptAt: Date;
    clearDenoiseJobId?: boolean;
    now?: Date;
  }): Promise<TranscriptionJob | undefined> {
    const now = input.now ?? new Date();
    const updated = await this.jobs.findOneAndUpdate(
      { recordingId: input.recordingId, state: 'processing', attempts: input.attempt },
      {
        $set: {
          state: 'queued',
          errorCode: input.errorCode,
          errorMessage: input.errorMessage,
          retryable: true,
          nextAttemptAt: input.nextAttemptAt,
          ...(input.stage ? { stage: input.stage, lastErrorStage: input.stage } : {}),
          updatedAt: now
        },
        $unset: {
          processingStartedAt: '',
          ...(input.clearDenoiseJobId ? { denoiseJobId: '' } : {})
        }
      },
      { returnDocument: 'after' }
    );
    return updated ? jobValue(updated) : undefined;
  }

  async get(recordingId: string): Promise<TranscriptionJob | undefined> {
    const job = await this.jobs.findOne({ recordingId });
    return job ? jobValue(job) : undefined;
  }

  async delete(recordingId: string): Promise<void> {
    await this.jobs.deleteOne({ recordingId });
  }

  /**
   * Atomically claims one queued job or reclaims one whose worker lease expired.
   * The claim is persistent, so a process restart can resume old queue items.
   */
  async claimNext(recordingId?: string, now = new Date()): Promise<TranscriptionJob | undefined> {
    const staleBefore = new Date(now.getTime() - this.leaseMs);
    const eligibility: Document = {
      $or: [
        {
          state: 'queued',
          $or: [{ nextAttemptAt: { $exists: false } }, { nextAttemptAt: { $lte: now } }]
        },
        { state: 'processing', processingStartedAt: { $lt: staleBefore } }
      ]
    };
    if (recordingId) eligibility.recordingId = recordingId;
    const claimed = await this.jobs.findOneAndUpdate(
      eligibility,
      {
        // Normalize pre-mandatory-mode jobs when they enter the diarized worker.
        $set: { state: 'processing', mode: 'diarized', processingStartedAt: now, updatedAt: now },
        $inc: { attempts: 1 },
        $unset: { nextAttemptAt: '' }
      },
      { sort: { createdAt: 1 }, returnDocument: 'after' }
    );
    return claimed ? jobValue(claimed) : undefined;
  }

  async markCompleted(input: {
    recordingId: string;
    attempt: number;
    transcriptText: string;
    turns?: RecordingTranscriptTurn[];
    diarizer?: { model: string; revision?: string };
    clipManifest?: TranscriptionClipManifest;
    languageCodes: string[];
    model: string;
    now?: Date;
  }): Promise<TranscriptionJob | undefined> {
    const now = input.now ?? new Date();
    const updated = await this.jobs.findOneAndUpdate(
      { recordingId: input.recordingId, state: 'processing', attempts: input.attempt },
      {
        $set: {
          state: 'completed',
          provider: 'openai',
          model: input.model,
          transcriptText: input.transcriptText,
          ...(input.turns ? { turns: input.turns } : {}),
          ...(input.diarizer ? { diarizer: input.diarizer } : {}),
          ...(input.clipManifest ? { clipManifest: input.clipManifest } : {}),
          languageCodes: input.languageCodes,
          updatedAt: now,
          completedAt: now
        },
        $unset: {
          errorCode: '', errorMessage: '', retryable: '', processingStartedAt: '', stage: '', diarization: '',
          nextAttemptAt: '', lastErrorStage: '',
          ...(input.turns ? {} : { turns: '' }), ...(input.diarizer ? {} : { diarizer: '' }),
          ...(input.clipManifest ? {} : { clipManifest: '' })
        }
      },
      { returnDocument: 'after' }
    );
    return updated ? jobValue(updated) : undefined;
  }

  async markFailed(input: {
    recordingId: string;
    attempt: number;
    errorCode: string;
    errorMessage: string;
    retryable: boolean;
    now?: Date;
  }): Promise<TranscriptionJob | undefined> {
    const now = input.now ?? new Date();
    const updated = await this.jobs.findOneAndUpdate(
      { recordingId: input.recordingId, state: 'processing', attempts: input.attempt },
      {
        $set: {
          state: 'failed',
          errorCode: input.errorCode,
          errorMessage: input.errorMessage,
          retryable: input.retryable,
          updatedAt: now
        },
        $unset: { processingStartedAt: '' }
      },
      { returnDocument: 'after' }
    );
    return updated ? jobValue(updated) : undefined;
  }
}

export async function createMongoTranscriptionRepository(database: Db): Promise<MongoTranscriptionRepository> {
  const repository = new MongoTranscriptionRepository(database);
  await repository.initialize();
  return repository;
}
