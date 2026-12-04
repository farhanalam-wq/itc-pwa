import { expect, test } from 'bun:test';
import type { AnalysisState, RecordingMetadata } from '@itc/domain';
import type { RecordingRepository } from '../repositories/demo-repository';
import type { TranscriptionJob, TranscriptionJobRepository } from '../repositories/mongo-transcription-repository';
import type { RecordingObjectStorage } from './storage/recording-storage';
import type { DiarizedTranscriptionPipeline } from './diarized-transcription';
import type { AudioTranscriptionProvider } from './openai-transcription';
import { OpenAITranscriptionWorker } from './openai-transcription-worker';
import { DenoiseError, type DenoiseProvider } from './denoise';

const now = new Date().toISOString();
  const denoisedAudio = {
    state: 'ready' as const, syncState: 'uploaded' as const,
    objectKey: 'local-recordings/2026/11/22/synthetic-recording.analysis.webm',
    mimeType: 'audio/webm', byteLength: 4, sha256: 'a'.repeat(64), sampleRateHz: 48_000,
    durationSeconds: 1, model: 'DeepFilterNet3', modelVersion: 'test'
  };

test('sends only the bound denoised analysis artifact through the mandatory diarization pipeline', async () => {
  const legacyJob: TranscriptionJob = {
    recordingId: 'synthetic-recording',
    state: 'processing',
    provider: 'openai',
    model: 'gpt-transcribe',
    attempts: 1,
    createdAt: now,
    updatedAt: now,
    analysisAudioObjectKey: 'local-recordings/2026/11/22/synthetic-recording.analysis.webm',
    analysisAudioSha256: 'a'.repeat(64)
  };
  const recording: RecordingMetadata = {
    id: legacyJob.recordingId,
    startedAt: now,
    durationSeconds: 1,
    mimeType: 'audio/webm',
    byteLength: 4,
    syncState: 'uploaded',
    analysisState: 'not_started',
    storageDriver: 'local',
    objectKey: 'local-recordings/2026/11/22/synthetic-recording.webm',
    denoisedAnalysisAudio: denoisedAudio
  };
  let pipelineCalls = 0;
  let directProviderCalls = 0;
  let enqueuedMode: 'diarized' | undefined;
  let enqueuedArtifact: { objectKey: string; sha256: string } | undefined;
  let completedInput: Parameters<TranscriptionJobRepository['markCompleted']>[0] | undefined;

  const jobs = {
    claimNext: async () => legacyJob,
    checkpoint: async () => true,
    markCompleted: async (input: Parameters<TranscriptionJobRepository['markCompleted']>[0]) => {
      completedInput = input;
      return {
        ...legacyJob,
        state: 'completed' as const,
        transcriptText: input.transcriptText,
        turns: input.turns,
        diarizer: input.diarizer
      };
    },
    markFailed: async () => undefined,
    get: async () => legacyJob,
    enqueue: async (_recordingId: string, _model?: string, mode?: 'diarized', artifact?: { objectKey: string; sha256: string }) => {
      enqueuedMode = mode;
      enqueuedArtifact = artifact;
      return { ...legacyJob, state: 'queued' as const, mode };
    },
    delete: async () => undefined,
    retry: async () => undefined,
    reprocess: async () => undefined
  } as unknown as TranscriptionJobRepository;

  const repository = {
    getRecording: async () => recording,
    transitionAnalysisState: async () => true,
    transitionConversationAnalysisState: async () => true
  } as unknown as RecordingRepository;
  const storage = {
    readFinal: async (objectKey: string) => {
      expect(objectKey).toBe(denoisedAudio.objectKey);
      return new Uint8Array([1, 2, 3, 4]);
    }
  } as unknown as RecordingObjectStorage;
  const provider: AudioTranscriptionProvider = {
    async transcribe() {
      directProviderCalls += 1;
      throw new Error('The whole-file fallback must not run.');
    }
  };
  const diarized = {
    async transcribe({ job, bytes }: { job: TranscriptionJob; bytes: Uint8Array }) {
      pipelineCalls += 1;
      expect(job.mode).toBeUndefined();
      expect([...bytes]).toEqual([1, 2, 3, 4]);
      return {
        text: 'Speaker 1: synthetic words',
        turns: [{ id: 'turn-1', speaker: 'Speaker 1', startMs: 0, endMs: 1000, text: 'synthetic words', overlapsSpeech: false }],
        diarizer: { model: 'pyannote/speaker-diarization-community-1', revision: 'synthetic-revision' },
        languageCodes: ['en'],
        model: 'gpt-transcribe'
      };
    }
  } as unknown as DiarizedTranscriptionPipeline;

  const worker = new OpenAITranscriptionWorker(jobs, repository, storage, provider, diarized, {
    denoise: { run: async () => { throw new Error('The device artifact must bypass server denoising.'); } }
  });
  await worker.enqueue(legacyJob.recordingId);
  expect(enqueuedMode).toBe('diarized');
  expect(enqueuedArtifact).toEqual({
    objectKey: denoisedAudio.objectKey,
    sha256: denoisedAudio.sha256
  });
  const result = await worker.runNext(legacyJob.recordingId);

  expect(result.state).toBe('completed');
  expect(pipelineCalls).toBe(1);
  expect(directProviderCalls).toBe(0);
  expect(completedInput?.diarizer?.model).toBe('pyannote/speaker-diarization-community-1');
  expect(completedInput?.turns).toHaveLength(1);
});

test('queues raw-only legacy recordings for server denoising without a device artifact', async () => {
  let enqueuedArtifact: { objectKey: string; sha256: string } | undefined = { objectKey: 'unset', sha256: 'unset' };
  const jobs = {
    enqueue: async (
      recordingId: string,
      _model?: string,
      mode?: 'diarized',
      artifact?: { objectKey: string; sha256: string }
    ) => {
      enqueuedArtifact = artifact;
      return {
        recordingId,
        state: 'queued' as const,
        provider: 'openai' as const,
        model: 'gpt-transcribe',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
        mode
      };
    },
    delete: async () => undefined
  } as unknown as TranscriptionJobRepository;
  const recording = {
    id: 'legacy-recording', syncState: 'uploaded', objectKey: 'legacy.webm', storageDriver: 'local',
    startedAt: now, durationSeconds: 1, mimeType: 'audio/webm', byteLength: 4, analysisState: 'not_started'
  } as RecordingMetadata;
  const repository = {
    getRecording: async () => recording
  } as unknown as RecordingRepository;
  const worker = new OpenAITranscriptionWorker(
    jobs, repository, {} as RecordingObjectStorage, {} as AudioTranscriptionProvider, {} as DiarizedTranscriptionPipeline,
    { denoise: { run: async () => { throw new Error('unused'); } } }
  );
  const job = await worker.enqueue(recording.id);
  expect(job.state).toBe('queued');
  expect(enqueuedArtifact).toBeUndefined();
});

function pipelineFixture(options: {
  denoise?: DenoiseProvider;
  recordingDurationSeconds?: number;
  deviceArtifactDurationSeconds?: number;
  prepareDenoiseInput?: () => Promise<{
    bytes: Uint8Array<ArrayBuffer>;
    mimeType: string;
    durationSeconds: number;
    sha256: string;
  }>;
}) {
  const recordingId = 'synthetic-pipeline-recording';
  let job: TranscriptionJob = {
    recordingId,
    state: 'processing',
    provider: 'openai',
    model: 'gpt-transcribe',
    attempts: 1,
    createdAt: now,
    updatedAt: now
  };
  let recording: RecordingMetadata = {
    id: recordingId,
    startedAt: now,
    durationSeconds: options.recordingDurationSeconds ?? 1,
    mimeType: 'audio/webm',
    byteLength: 4,
    syncState: 'uploaded',
    analysisState: 'not_started',
    storageDriver: 'local',
    objectKey: 'local-recordings/synthetic-pipeline-recording.webm',
    ...(options.deviceArtifactDurationSeconds === undefined ? {} : {
      denoisedAnalysisAudio: {
        state: 'ready' as const,
        source: 'device' as const,
        syncState: 'uploaded' as const,
        objectKey: 'local-recordings/synthetic-pipeline-recording.device.ogg',
        byteLength: 3,
        mimeType: 'audio/ogg',
        sha256: 'e'.repeat(64),
        sampleRateHz: 48_000,
        durationSeconds: options.deviceArtifactDurationSeconds
      }
    })
  };
  const analysisStates: AnalysisState[] = [];
  const stored = {
    driver: 'local' as const,
    objectKey: 'local-recordings/synthetic-pipeline-recording.analysis.ogg',
    byteLength: 3,
    mimeType: 'audio/ogg',
    sha256: 'b'.repeat(64)
  };
  let transcriptBytes: number[] = [];
  let diarizedCalls = 0;
  let denoiseCalls = 0;

  const jobs = {
    claimNext: async () => job,
    checkpoint: async (_recordingId: string, _attempt: number, update: Partial<TranscriptionJob>) => {
      job = { ...job, ...update };
      return true;
    },
    markCompleted: async (input: Parameters<TranscriptionJobRepository['markCompleted']>[0]) => {
      job = {
        ...job,
        state: 'completed',
        transcriptText: input.transcriptText,
        turns: input.turns,
        diarizer: input.diarizer,
        completedAt: now
      };
      return job;
    },
    markFailed: async (input: Parameters<TranscriptionJobRepository['markFailed']>[0]) => {
      job = {
        ...job,
        state: 'failed',
        errorCode: input.errorCode,
        errorMessage: input.errorMessage,
        retryable: input.retryable
      };
      return job;
    },
    scheduleRetry: async (input: Parameters<TranscriptionJobRepository['scheduleRetry']>[0]) => {
      job = {
        ...job,
        state: 'queued',
        lastErrorStage: input.stage,
        nextAttemptAt: input.nextAttemptAt.toISOString(),
        errorCode: input.errorCode,
        ...(input.clearDenoiseJobId ? { denoiseJobId: undefined } : {})
      };
      return job;
    },
    get: async () => job,
    enqueue: async () => job,
    delete: async () => undefined,
    retry: async () => job,
    reprocess: async () => job
  } as unknown as TranscriptionJobRepository;

  const repository = {
    getRecording: async () => recording,
    beginServerDenoise: async () => {
      recording = {
        ...recording,
        denoisedAnalysisAudio: { state: 'queued', source: 'server', syncState: 'queued' }
      };
      return recording;
    },
    setServerDenoiseState: async (_id: string, state: RecordingMetadata['analysisState'] & string, update?: { errorCode?: string }) => {
      recording = {
        ...recording,
        denoisedAnalysisAudio: {
          ...(recording.denoisedAnalysisAudio ?? {}),
          state: state as NonNullable<RecordingMetadata['denoisedAnalysisAudio']>['state'],
          source: 'server',
          syncState: state === 'ready' ? 'uploaded' : 'queued',
          ...(update?.errorCode ? { errorCode: update.errorCode } : {})
        }
      };
      return true;
    },
    completeServerDenoisedAnalysisAudio: async (
      _id: string,
      completed: typeof stored,
      metadata: { sampleRateHz: number; durationSeconds: number; model: string; modelVersion: string }
    ) => {
      recording = {
        ...recording,
        denoisedAnalysisAudio: {
          state: 'ready',
          source: 'server',
          syncState: 'uploaded',
          objectKey: completed.objectKey,
          byteLength: completed.byteLength,
          mimeType: completed.mimeType,
          sha256: completed.sha256,
          ...metadata
        }
      };
      return recording;
    },
    transitionAnalysisState: async (_id: string, next: AnalysisState) => {
      analysisStates.push(next);
      recording = { ...recording, analysisState: next };
      return true;
    },
    transitionConversationAnalysisState: async () => true
  } as unknown as RecordingRepository;

  const storage = {
    readFinal: async (objectKey: string) => objectKey === stored.objectKey
      ? new Uint8Array([9, 9, 9])
      : new Uint8Array([1, 2, 3, 4]),
    putFinal: async () => stored,
    deleteFinal: async () => undefined
  } as unknown as RecordingObjectStorage;

  const denoise: DenoiseProvider = {
    run: async (_input, runOptions) => {
      denoiseCalls += 1;
      await runOptions?.onJobId?.('fc-synthetic-job');
      return {
        bytes: new Uint8Array([7, 7, 7]),
        mimeType: 'audio/ogg',
        sha256: stored.sha256,
        byteLength: stored.byteLength,
        durationSeconds: 1,
        sampleRateHz: 48_000,
        model: 'DeepFilterNet3',
        modelVersion: 'test-version',
        jobId: 'fc-synthetic-job'
      };
    },
    ...options.denoise
  };

  const diarized = {
    async transcribe({ bytes, checkpoint }: {
      bytes: Uint8Array;
      checkpoint?: (stage: 'diarizing' | 'transcribing') => Promise<void>;
    }) {
      diarizedCalls += 1;
      transcriptBytes = [...bytes];
      await checkpoint?.('diarizing');
      await checkpoint?.('transcribing');
      return {
        text: 'Speaker 1: synthetic words',
        turns: [{ id: 'turn-1', speaker: 'Speaker 1', startMs: 0, endMs: 1000, text: 'synthetic words', overlapsSpeech: false }],
        diarizer: { model: 'pyannote/speaker-diarization-community-1', revision: 'synthetic-revision' },
        languageCodes: ['en'],
        model: 'gpt-transcribe'
      };
    }
  } as unknown as DiarizedTranscriptionPipeline;

  const worker = new OpenAITranscriptionWorker(
    jobs,
    repository,
    storage,
    { transcribe: async () => { throw new Error('The whole-file fallback must not run.'); } } as AudioTranscriptionProvider,
    diarized,
    {
      denoise,
      prepareDenoiseInput: options.prepareDenoiseInput ?? (async () => ({
        bytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: 'audio/ogg',
        durationSeconds: 1,
        sha256: 'c'.repeat(64)
      }))
    }
  );

  return {
    worker,
    getRecording: () => recording,
    getJob: () => job,
    analysisStates,
    getTranscriptBytes: () => transcriptBytes,
    getDiarizedCalls: () => diarizedCalls,
    getDenoiseCalls: () => denoiseCalls
  };
}

test('prepares and denoises a raw-only recording before diarization', async () => {
  const fixture = pipelineFixture({});
  const result = await fixture.worker.runNext('synthetic-pipeline-recording');

  expect(result.state).toBe('completed');
  expect(fixture.getDenoiseCalls()).toBe(1);
  expect(fixture.getDiarizedCalls()).toBe(1);
  expect(fixture.getTranscriptBytes()).toEqual([9, 9, 9]);
  expect(fixture.analysisStates).toEqual(['preparing', 'denoising', 'transcribing', 'ready']);
  expect(fixture.getRecording().denoisedAnalysisAudio).toMatchObject({
    state: 'ready',
    source: 'server',
    syncState: 'uploaded',
    sampleRateHz: 48_000,
    model: 'DeepFilterNet3'
  });
  expect(fixture.getJob()).toMatchObject({
    state: 'completed',
    stage: 'transcribing',
    analysisAudioSource: 'server',
    analysisAudioObjectKey: 'local-recordings/synthetic-pipeline-recording.analysis.ogg'
  });
});

test.each([false, true])('schedules a denoise retry after a remote job fails: %s', async (remoteJobFailed) => {
  const fixture = pipelineFixture({
    denoise: {
      run: async (_input, options) => {
        await options?.onJobId?.('fc-synthetic-retry');
        throw new DenoiseError('denoise_unavailable', 'Modal is temporarily unavailable.', true, remoteJobFailed);
      }
    }
  });
  const result = await fixture.worker.runNext('synthetic-pipeline-recording');

  expect(result.state).toBe('retrying');
  expect(fixture.getDiarizedCalls()).toBe(0);
  expect(fixture.getRecording().denoisedAnalysisAudio).toMatchObject({
    state: 'queued',
    source: 'server',
    errorCode: 'denoise_unavailable'
  });
  expect(fixture.getJob()).toMatchObject({
    state: 'queued',
    lastErrorStage: 'denoising',
    errorCode: 'denoise_unavailable'
  });
  expect(fixture.analysisStates).not.toContain('error');
  expect(fixture.getJob().denoiseJobId).toBe(remoteJobFailed ? undefined : 'fc-synthetic-retry');
});

test('fails permanently without denoising when the original cannot be prepared', async () => {
  const fixture = pipelineFixture({
    prepareDenoiseInput: async () => {
      throw new DenoiseError('unsupported_audio_format', 'The original could not be decoded.', false);
    }
  });
  const result = await fixture.worker.runNext('synthetic-pipeline-recording');

  expect(result.state).toBe('failed');
  expect(fixture.getDenoiseCalls()).toBe(0);
  expect(fixture.getDiarizedCalls()).toBe(0);
  expect(fixture.analysisStates).toEqual(['preparing', 'error']);
  expect(fixture.getRecording().denoisedAnalysisAudio).toMatchObject({
    state: 'failed',
    errorCode: 'unsupported_audio_format'
  });
});

test('rejects a denoised artifact whose duration does not match the original', async () => {
  const fixture = pipelineFixture({
    prepareDenoiseInput: async () => ({
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: 'audio/ogg',
      durationSeconds: 60,
      sha256: 'c'.repeat(64)
    }),
    denoise: {
      run: async () => ({
        bytes: new Uint8Array([7, 7, 7]),
        mimeType: 'audio/ogg',
        sha256: 'd'.repeat(64),
        byteLength: 3,
        durationSeconds: 10,
        sampleRateHz: 48_000,
        model: 'DeepFilterNet3',
        modelVersion: 'test-version',
        jobId: 'fc-synthetic-job'
      })
    }
  });
  const result = await fixture.worker.runNext('synthetic-pipeline-recording');

  expect(result.state).toBe('failed');
  expect(fixture.getDiarizedCalls()).toBe(0);
  expect(fixture.getRecording().denoisedAnalysisAudio).toMatchObject({
    state: 'failed',
    errorCode: 'denoised_audio_duration_mismatch'
  });
  expect(fixture.getRecording().denoisedAnalysisAudio?.objectKey).toBeUndefined();
});

test('uses a complete device artifact without calling Modal', async () => {
  const fixture = pipelineFixture({ recordingDurationSeconds: 60, deviceArtifactDurationSeconds: 59 });
  const result = await fixture.worker.runNext('synthetic-pipeline-recording');

  expect(result.state).toBe('completed');
  expect(fixture.getDenoiseCalls()).toBe(0);
  expect(fixture.getDiarizedCalls()).toBe(1);
  expect(fixture.getRecording().denoisedAnalysisAudio).toMatchObject({ source: 'device' });
});

test('falls back to server denoising when the device artifact is too short', async () => {
  const fixture = pipelineFixture({ recordingDurationSeconds: 60, deviceArtifactDurationSeconds: 10 });
  const result = await fixture.worker.runNext('synthetic-pipeline-recording');

  expect(result.state).toBe('completed');
  expect(fixture.getDenoiseCalls()).toBe(1);
  expect(fixture.getDiarizedCalls()).toBe(1);
  expect(fixture.getRecording().denoisedAnalysisAudio).toMatchObject({ source: 'server' });
});
