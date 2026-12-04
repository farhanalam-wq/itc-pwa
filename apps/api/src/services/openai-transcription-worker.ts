import type { RecordingMetadata } from '@itc/domain';
import type { RecordingRepository } from '../repositories/demo-repository';
import type { TranscriptionJob, TranscriptionJobRepository } from '../repositories/mongo-transcription-repository';
import {
  AudioTranscriptionError,
  OPENAI_TRANSCRIPTION_MODEL,
  type AudioTranscriptionProvider
} from './openai-transcription';
import type { DiarizedTranscriptionPipeline } from './diarized-transcription';
import type { RecordingObjectStorage } from './storage/recording-storage';
import {
  DENOISE_MODEL,
  DenoiseError,
  type DenoiseProvider,
  type DenoiseResult,
  type PreparedDenoiseInput
} from './denoise';
import { prepareOriginalForDenoise } from './denoise-audio';

export type TranscriptionRunResult =
  | { state: 'completed'; job: TranscriptionJob }
  | { state: 'failed'; job: TranscriptionJob }
  | { state: 'retrying'; job: TranscriptionJob }
  | { state: 'busy'; job: TranscriptionJob }
  | { state: 'not_ready'; job?: TranscriptionJob };

export interface TranscriptionWorkerOptions {
  denoise: DenoiseProvider;
  maxDenoiseAttempts?: number;
  prepareDenoiseInput?: (input: { bytes: Uint8Array; mimeType: string }, signal: AbortSignal) => Promise<{
    bytes: Uint8Array<ArrayBuffer>;
    mimeType: string;
    durationSeconds: number;
    sha256: string;
  }>;
  now?: () => number;
}

const RETRY_DELAYS_MS = [30_000, 120_000, 480_000, 1_800_000];

function retryDelayMs(attempts: number): number {
  return RETRY_DELAYS_MS[Math.min(Math.max(0, attempts - 1), RETRY_DELAYS_MS.length - 1)]!;
}

/**
 * Coordinates durable queue state, configured audio storage, optional
 * server-side denoising, and the provider. Call `runNext` at startup and after
 * queueing a completed recording. A stale processing lease is reclaimable
 * after a process restart.
 */
export class OpenAITranscriptionWorker {
  private readonly denoise: DenoiseProvider;
  private readonly maxDenoiseAttempts: number;
  private readonly prepareDenoiseInput: NonNullable<TranscriptionWorkerOptions['prepareDenoiseInput']>;
  private readonly now: () => number;

  constructor(
    private readonly jobs: TranscriptionJobRepository,
    private readonly recordings: RecordingRepository,
    private readonly storage: RecordingObjectStorage,
    private readonly provider: AudioTranscriptionProvider,
    private readonly diarized: DiarizedTranscriptionPipeline,
    options: TranscriptionWorkerOptions
  ) {
    this.denoise = options.denoise;
    this.maxDenoiseAttempts = options.maxDenoiseAttempts ?? 5;
    this.prepareDenoiseInput = options.prepareDenoiseInput ?? prepareOriginalForDenoise;
    this.now = options.now ?? Date.now;
  }

  async enqueue(recordingId: string): Promise<TranscriptionJob> {
    const recording = await this.recordings.getRecording(recordingId);
    if (!recording || recording.syncState !== 'uploaded' || !recording.objectKey) {
      throw new Error('Only a durably uploaded recording can be queued for audio analysis.');
    }
    const audio = this.usableArtifact(recording);
    const artifact = audio ? { objectKey: audio.objectKey, sha256: audio.sha256 } : undefined;
    const job = await this.jobs.enqueue(recordingId, OPENAI_TRANSCRIPTION_MODEL, 'diarized', artifact);
    // A deletion may finish while a transcript request is queueing work.
    const latest = await this.recordings.getRecording(recordingId);
    if (!latest) {
      await this.jobs.delete(recordingId);
      throw new Error('The recording was deleted before audio analysis could be queued.');
    }
    if (artifact && (latest.denoisedAnalysisAudio?.objectKey !== artifact.objectKey
      || latest.denoisedAnalysisAudio.sha256 !== artifact.sha256)) {
      throw new Error('The denoised analysis audio changed before audio analysis could be queued.');
    }
    return job;
  }

  async runNext(recordingId?: string): Promise<TranscriptionRunResult> {
    const job = await this.jobs.claimNext(recordingId);
    if (!job) {
      const existing = recordingId ? await this.jobs.get(recordingId) : undefined;
      if (existing?.state === 'processing') return { state: 'busy', job: existing };
      return { state: 'not_ready', job: existing };
    }

    const controller = new AbortController();
    let stage: TranscriptionJob['stage'] = job.stage ?? 'preparing';
    const renew = async (
      update: Parameters<TranscriptionJobRepository['checkpoint']>[2] = {}
    ) => {
      controller.signal.throwIfAborted();
      if (!await this.jobs.checkpoint(job.recordingId, job.attempts, update)) {
        controller.abort(new Error('The transcription lease was lost.'));
        controller.signal.throwIfAborted();
      }
      if (update.stage) stage = update.stage;
    };
    let renewing = false;
    const heartbeat = setInterval(() => {
      if (renewing) return;
      renewing = true;
      void renew().catch(() => controller.abort(new Error('Could not renew the transcription lease.')))
        .finally(() => { renewing = false; });
    }, 30_000);

    try {
      const recording = await this.recordings.getRecording(job.recordingId);
      if (!this.isStored(recording)) {
        const failed = await this.jobs.markFailed({
          recordingId: job.recordingId,
          attempt: job.attempts,
          errorCode: 'original_audio_unavailable',
          errorMessage: 'The stored original recording is unavailable. Re-upload or re-record before analysis.',
          retryable: false
        });
        if (!failed) return { state: 'not_ready' };
        await this.recordings.transitionAnalysisState(job.recordingId, 'error');
        return { state: 'failed', job: failed };
      }

      let artifact = this.usableArtifact(recording);
      if (!artifact) {
        const begun = await this.recordings.beginServerDenoise(recording.id);
        const landed = begun ? this.usableArtifact(begun) : undefined;
        if (landed) {
          artifact = landed;
          await renew({
            analysisAudioSource: landed.source,
            analysisAudioObjectKey: landed.objectKey,
            analysisAudioSha256: landed.sha256
          });
        } else {
          await this.recordings.transitionAnalysisState(recording.id, 'preparing');
          await this.recordings.setServerDenoiseState(recording.id, 'preparing', { attempts: job.attempts });
          await renew({ stage: 'preparing', analysisAudioSource: 'server' });

          const originalBytes = await this.storage.readFinal(recording.objectKey, recording.storageDriver);
          const prepared = await this.prepareDenoiseInput(
            { bytes: originalBytes, mimeType: recording.mimeType },
            controller.signal
          );
          controller.signal.throwIfAborted();

          await this.recordings.transitionAnalysisState(recording.id, 'denoising');
          await this.recordings.setServerDenoiseState(recording.id, 'denoising', { attempts: job.attempts });
          await renew({
            stage: 'denoising',
            analysisAudioSource: 'server',
            denoiseModel: DENOISE_MODEL,
            denoiseStartedAt: new Date(this.now()).toISOString()
          });

          const denoised = await this.denoise.run({
            ...prepared,
            recordingId: recording.id
          } satisfies PreparedDenoiseInput, {
            resumeJobId: job.denoiseJobId,
            onJobId: async (denoiseJobId) => {
              await renew({ stage: 'denoising', denoiseJobId });
            },
            signal: controller.signal
          });
          controller.signal.throwIfAborted();

          // A device artifact may finish while Modal is working. Never overwrite it.
          const latest = await this.recordings.getRecording(recording.id);
          const deviceArtifact = latest ? this.usableArtifact(latest) : undefined;
          if (deviceArtifact) {
            artifact = deviceArtifact;
            await renew({
              analysisAudioSource: deviceArtifact.source,
              analysisAudioObjectKey: deviceArtifact.objectKey,
              analysisAudioSha256: deviceArtifact.sha256
            });
          } else {
            artifact = await this.storeServerArtifact(recording, denoised, prepared.durationSeconds, renew);
          }
        }
      } else if (job.analysisAudioObjectKey !== artifact.objectKey || job.analysisAudioSha256 !== artifact.sha256) {
        await renew({
          analysisAudioSource: artifact.source,
          analysisAudioObjectKey: artifact.objectKey,
          analysisAudioSha256: artifact.sha256
        });
      }

      const bound = await this.jobs.get(recording.id);
      if (!bound?.analysisAudioObjectKey || !bound.analysisAudioSha256) {
        throw new AudioTranscriptionError(
          'analysis_audio_binding_missing',
          'The analysis audio artifact could not be bound to this job.',
          true
        );
      }
      const bytes = await this.storage.readFinal(bound.analysisAudioObjectKey, recording.storageDriver);
      await this.recordings.transitionAnalysisState(recording.id, 'transcribing');
      stage = 'diarizing';
      const result = await this.diarized.transcribe({
        job: bound,
        bytes,
        mimeType: artifact.mimeType,
        expectedDurationSeconds: artifact.durationSeconds,
        provider: this.provider,
        signal: controller.signal,
        checkpoint: (nextStage, diarization) => renew({ stage: nextStage, diarization })
      });
      controller.signal.throwIfAborted();
      const completed = await this.jobs.markCompleted({
        recordingId: recording.id,
        attempt: job.attempts,
        transcriptText: result.text,
        turns: result.turns,
        diarizer: result.diarizer,
        clipManifest: result.clipManifest,
        languageCodes: result.languageCodes,
        model: result.model
      });
      if (!completed) return { state: 'not_ready' };
      await this.recordings.transitionAnalysisState(recording.id, 'ready');
      return { state: 'completed', job: completed };
    } catch (error) {
      if (controller.signal.aborted) return { state: 'not_ready' };

      if (error instanceof DenoiseError && error.retryable && job.attempts < this.maxDenoiseAttempts) {
        const nextAttemptAt = new Date(this.now() + retryDelayMs(job.attempts));
        const retrying = await this.jobs.scheduleRetry({
          recordingId: job.recordingId,
          attempt: job.attempts,
          errorCode: error.code,
          errorMessage: error.message,
          stage,
          nextAttemptAt,
          clearDenoiseJobId: error.remoteJobFailed
        });
        if (!retrying) return { state: 'not_ready' };
        await this.recordings.setServerDenoiseState(job.recordingId, 'queued', {
          errorCode: error.code,
          errorMessage: error.message,
          attempts: job.attempts
        });
        return { state: 'retrying', job: retrying };
      }

      const normalized = error instanceof AudioTranscriptionError || error instanceof DenoiseError
        ? error
        : new AudioTranscriptionError(
          'transcription_failed',
          'Audio analysis could not be completed. The stored recording remains available for retry.',
          true
        );
      const failed = await this.jobs.markFailed({
        recordingId: job.recordingId,
        attempt: job.attempts,
        errorCode: normalized.code,
        errorMessage: normalized.message,
        retryable: normalized.retryable
      });
      if (!failed) return { state: 'not_ready' };
      if (stage === 'preparing' || stage === 'denoising') {
        await this.recordings.setServerDenoiseState(job.recordingId, 'failed', {
          errorCode: normalized.code,
          errorMessage: normalized.message,
          attempts: job.attempts
        });
      }
      await this.recordings.transitionAnalysisState(job.recordingId, 'error');
      return { state: 'failed', job: failed };
    } finally {
      clearInterval(heartbeat);
    }
  }

  private async storeServerArtifact(
    recording: RecordingMetadata & { objectKey: string },
    denoised: DenoiseResult,
    expectedDurationSeconds: number,
    renew: (update: Parameters<TranscriptionJobRepository['checkpoint']>[2]) => Promise<void>
  ) {
    // A complete analysis copy must match the duration of the prepared
    // original. Reject a truncated or padded result before it is stored.
    const toleranceSeconds = Math.max(2, Math.min(5, expectedDurationSeconds * 0.05));
    if (!Number.isFinite(denoised.durationSeconds)
      || Math.abs(denoised.durationSeconds - expectedDurationSeconds) > toleranceSeconds) {
      throw new DenoiseError(
        'denoised_audio_duration_mismatch',
        'The denoised analysis audio did not match the duration of the original recording.',
        false
      );
    }
    const stored = await this.storage.putFinal({
      id: recording.id,
      startedAt: recording.startedAt,
      mimeType: denoised.mimeType,
      bytes: denoised.bytes,
      artifact: 'analysis'
    });
    const completed = await this.recordings.completeServerDenoisedAnalysisAudio(recording.id, stored, {
      durationSeconds: denoised.durationSeconds,
      sampleRateHz: denoised.sampleRateHz,
      model: denoised.model,
      modelVersion: denoised.modelVersion
    });
    if (!completed) {
      await this.storage.deleteFinal(stored.objectKey, stored.driver).catch(() => undefined);
      throw new DenoiseError('denoise_metadata_conflict', 'The denoised artifact could not be bound to the recording.', true);
    }
    await renew({
      analysisAudioSource: 'server',
      analysisAudioObjectKey: stored.objectKey,
      analysisAudioSha256: stored.sha256,
      denoiseModel: denoised.model,
      denoiseModelVersion: denoised.modelVersion,
      denoiseCompletedAt: new Date(this.now()).toISOString()
    });
    return {
      objectKey: stored.objectKey,
      sha256: stored.sha256,
      mimeType: denoised.mimeType,
      durationSeconds: denoised.durationSeconds,
      source: 'server' as const
    };
  }

  private isStored(recording: RecordingMetadata | undefined): recording is RecordingMetadata & { objectKey: string } {
    return Boolean(recording && recording.syncState === 'uploaded' && recording.objectKey);
  }

  private usableArtifact(recording: RecordingMetadata): {
    objectKey: string;
    sha256: string;
    mimeType: string;
    durationSeconds: number;
    source: 'device' | 'server';
  } | undefined {
    const audio = recording.denoisedAnalysisAudio;
    if (!audio || audio.state !== 'ready' || audio.sampleRateHz !== 48_000
      || audio.syncState !== 'uploaded' || !audio.objectKey || !audio.sha256
      || !audio.mimeType || !audio.durationSeconds || audio.durationSeconds <= 0) return undefined;
    // An artifact that cannot cover the registered recording is incomplete;
    // fall back to server denoising instead of sending a partial copy.
    const toleranceSeconds = Math.max(2, Math.min(5, recording.durationSeconds * 0.05));
    if (Math.abs(audio.durationSeconds - recording.durationSeconds) > toleranceSeconds) return undefined;
    return {
      objectKey: audio.objectKey,
      sha256: audio.sha256,
      mimeType: audio.mimeType,
      durationSeconds: audio.durationSeconds,
      source: audio.source ?? 'device'
    };
  }
}
