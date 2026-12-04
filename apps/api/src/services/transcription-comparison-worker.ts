import { createHash } from 'node:crypto';
import type { RecordingMetadata, TranscriptionComparisonProvider, TranscriptionComparisonRun } from '@itc/domain';
import type { RecordingRepository } from '../repositories/demo-repository';
import type { MongoRecordingRepository } from '../repositories/mongo-recording-repository';
import type { ComparisonArtifact, ComparisonDocument, MongoTranscriptionComparisonRepository } from '../repositories/mongo-transcription-comparison-repository';
import type { TranscriptionJobRepository } from '../repositories/mongo-transcription-repository';
import { GEMINI_LIVE_TRANSCRIPTION_MODEL, GeminiMissingFinalError, transcribeGeminiLive } from '../prototypes/gemini-live-transcription';
import { OPENAI_LIVE_SAMPLE_RATE, OPENAI_LIVE_TRANSCRIPTION_MODEL, transcribeOpenAIRealtime } from '../prototypes/openai-realtime-transcription';
import { BYTES_PER_MS, SAMPLE_RATE, TRANSCRIPTION_CLIP_VERSION, wavFromPcm } from './diarization-audio';
import type { DiarizedTranscriptionPipeline } from './diarized-transcription';
import { AudioTranscriptionError, OPENAI_TRANSCRIPTION_MODEL, type AudioTranscriptionProvider } from './openai-transcription';
import type { RecordingObjectStorage } from './storage/recording-storage';

const MAX_CLIP_TEXT_LENGTH = 2000;

export function comparisonArtifact(recording?: RecordingMetadata): ComparisonArtifact | undefined {
  const audio = recording?.denoisedAnalysisAudio;
  if (recording?.syncState !== 'uploaded' || !recording.storageDriver || audio?.state !== 'ready'
    || audio.syncState !== 'uploaded' || audio.sampleRateHz !== 48_000 || !audio.objectKey || !audio.sha256
    || !audio.mimeType || !audio.durationSeconds) return undefined;
  return { objectKey: audio.objectKey, sha256: audio.sha256, mimeType: audio.mimeType,
    driver: recording.storageDriver, durationSeconds: audio.durationSeconds };
}

function matchesArtifact(expected: ComparisonArtifact, current?: ComparisonArtifact) {
  return current?.objectKey === expected.objectKey && current.sha256 === expected.sha256;
}

async function resampleOpenAI(pcm: Uint8Array, signal: AbortSignal) {
  const ffmpeg = Bun.which('ffmpeg');
  if (!ffmpeg) throw new Error('FFmpeg is unavailable.');
  const process = Bun.spawn([
    ffmpeg, '-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 's16le', '-ac', '1', '-ar', String(SAMPLE_RATE),
    '-i', 'pipe:0', '-ar', String(OPENAI_LIVE_SAMPLE_RATE), '-f', 's16le', 'pipe:1'
  ], { stdin: new Blob([Uint8Array.from(pcm)]), stdout: 'pipe', stderr: 'ignore', signal });
  const [bytes, code] = await Promise.all([new Response(process.stdout).bytes(), process.exited]);
  if (code !== 0 || !bytes.length) throw new Error('Could not prepare OpenAI Realtime audio.');
  return bytes;
}

export class TranscriptionComparisonWorker {
  constructor(
    private readonly comparisons: MongoTranscriptionComparisonRepository,
    private readonly recordings: Pick<RecordingRepository, 'getRecording'>,
    private readonly transcripts: Pick<TranscriptionJobRepository, 'get'>,
    private readonly storage: Pick<RecordingObjectStorage, 'readFinal'>,
    private readonly diarized: Pick<DiarizedTranscriptionPipeline, 'prepareClips'>,
    private readonly fileProvider: AudioTranscriptionProvider,
    private readonly geminiProvider: typeof transcribeGeminiLive = transcribeGeminiLive
  ) {}

  providers() {
    const providers: { provider: TranscriptionComparisonProvider; model: string; configuration: string }[] = [
      { provider: 'openai-file', model: OPENAI_TRANSCRIPTION_MODEL, configuration: 'file-en-hi-bn-v1' },
      { provider: 'openai-realtime', model: OPENAI_LIVE_TRANSCRIPTION_MODEL, configuration: 'single-turn-en-hi-bn-v1' }
    ];
    if (Bun.env.GEMINI_API_KEY?.trim()) {
      providers.push({ provider: 'gemini-live', model: GEMINI_LIVE_TRANSCRIPTION_MODEL, configuration: 'single-turn-verbatim-en-hi-bn-v1' });
    }
    return providers;
  }

  async enqueuePending(recordings: Pick<MongoRecordingRepository, 'findPendingComparisons' | 'acknowledgeComparison'>, signal: AbortSignal) {
    const providers = this.providers();
    for (const recording of await recordings.findPendingComparisons()) {
      if (signal.aborted) return;
      const artifact = comparisonArtifact(recording);
      if (!artifact) continue;
      try {
        await this.comparisons.enqueue(recording.id, artifact, providers);
        if (await this.recordings.getRecording(recording.id)) {
          await recordings.acknowledgeComparison(recording.id, artifact);
        } else {
          await this.comparisons.deleteRecording(recording.id);
        }
      } catch {
        console.error(`Could not queue automatic transcription comparison for recording ${recording.id}.`);
      }
    }
  }

  async runNext(shutdown: AbortSignal) {
    if (shutdown.aborted) return false;
    const job = await this.comparisons.claimNext();
    if (!job?.lease) return false;
    const { token } = job.lease;
    const cancelled = new AbortController();
    const signal = AbortSignal.any([shutdown, cancelled.signal]);
    const save = async (fields: Parameters<MongoTranscriptionComparisonRepository['checkpoint']>[2] = {}) => {
      signal.throwIfAborted();
      if (!await this.comparisons.checkpoint(job._id, token, fields)) {
        cancelled.abort();
        signal.throwIfAborted();
      }
    };
    const heartbeat = setInterval(() => void save().catch(() => cancelled.abort()), 10_000);
    try {
      const active = async () => matchesArtifact(job.artifact, comparisonArtifact(await this.recordings.getRecording(job.recordingId)));
      if (!await active()) {
        await this.comparisons.finish(job._id, token, 'stale', { message: 'The analysis audio changed or was deleted.', retryable: false });
        return true;
      }
      const bytes = await this.storage.readFinal(job.artifact.objectKey, job.artifact.driver);
      if (createHash('sha256').update(bytes).digest('hex') !== job.artifact.sha256) {
        await this.comparisons.finish(job._id, token, 'stale', { message: 'The stored analysis audio does not match this comparison.', retryable: false });
        return true;
      }
      const baseline = await this.transcripts.get(job.recordingId);
      const saved = job.manifest ?? (baseline?.state === 'completed'
        && baseline.analysisAudioObjectKey === job.artifact.objectKey && baseline.analysisAudioSha256 === job.artifact.sha256
        && baseline.clipManifest?.version === TRANSCRIPTION_CLIP_VERSION ? baseline.clipManifest : undefined);
      const { pcm, clipManifest } = await this.diarized.prepareClips({
        bytes, mimeType: job.artifact.mimeType, expectedDurationSeconds: job.artifact.durationSeconds, signal,
        diarization: saved ? { ...saved, clips: saved.clips } : job.diarization,
        checkpoint: (_stage, diarization) => save({ diarization })
      });
      await save({ manifest: clipManifest });
      if (!clipManifest.clips.length) {
        await this.comparisons.finish(job._id, token, 'failed', { message: 'The diarizer found no audio clips to compare.', retryable: false });
        return true;
      }
      for (const run of job.runs) {
        if (run.state !== 'queued' && run.state !== 'processing') continue;
        if (!await active()) {
          await this.comparisons.finish(job._id, token, 'stale', { message: 'The analysis audio changed or was deleted.', retryable: false });
          return true;
        }
        await this.runProvider(job, run, pcm, clipManifest.clips, signal, async () => {
          if (!await active()) {
            await this.comparisons.finish(job._id, token, 'stale', { message: 'The analysis audio changed or was deleted.', retryable: false });
            cancelled.abort();
          }
          await save({ runs: job.runs });
        });
      }
      await save();
      await this.comparisons.finish(job._id, token, 'completed');
    } catch (error) {
      if (!signal.aborted) await this.comparisons.finish(job._id, token, 'failed', {
        message: error instanceof AudioTranscriptionError ? error.message : 'Could not prepare or resume the audio comparison.',
        retryable: error instanceof AudioTranscriptionError ? error.retryable : true
      });
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }

  private async runProvider(
    job: ComparisonDocument, run: TranscriptionComparisonRun, pcm: Uint8Array,
    clips: NonNullable<ComparisonDocument['manifest']>['clips'], signal: AbortSignal, save: () => Promise<void>
  ) {
    const started = performance.now();
    run.state = 'processing';
    await save();
    let currentClip: string | undefined;
    try {
      const wasResampled = run.provider === 'openai-realtime';
      const audio = wasResampled ? await resampleOpenAI(pcm, signal) : pcm;
      const bytesPerMs = wasResampled ? OPENAI_LIVE_SAMPLE_RATE * 2 / 1000 : BYTES_PER_MS;
      for (const clip of clips) {
        const previous = run.results[clip.id];
        if (previous && previous.state !== 'failed') continue;
        currentClip = clip.id;
        await save();
        const clipAudio = audio.subarray(clip.startMs * bytesPerMs, clip.endMs * bytesPerMs);
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
        let text: string;
        switch (run.provider) {
          case 'openai-file':
            text = (await this.fileProvider.transcribe({ recordingId: `${job.recordingId}-${clip.id}`,
              mimeType: 'audio/wav', bytes: wavFromPcm(clipAudio), signal: deadline })).text;
            break;
          case 'openai-realtime':
            text = await transcribeOpenAIRealtime(clipAudio, deadline, undefined, ['en', 'hi', 'bn']);
            break;
          case 'gemini-live':
            try {
              text = await this.geminiProvider(clipAudio, deadline, undefined, ['en-IN', 'hi-IN', 'bn-IN']);
            } catch (error) {
              signal.throwIfAborted();
              if (!(error instanceof GeminiMissingFinalError)) throw error;
              run.results[clip.id] = { state: 'failed', errorMessage: error.message };
              currentClip = undefined;
              await save();
              continue;
            }
            break;
        }
        if (text.length > MAX_CLIP_TEXT_LENGTH) throw new AudioTranscriptionError('transcription_failed', 'The provider returned an oversized result.');
        run.results[clip.id] = text.trim() ? { state: 'text', text } : { state: 'empty' };
        currentClip = undefined;
        await save();
      }
      const failures = Object.values(run.results).filter(({ state }) => state === 'failed');
      run.state = !failures.length ? 'completed' : failures.length === clips.length ? 'failed' : 'partial';
      if (failures.length) {
        run.errorMessage = `Gemini Live returned no final transcript for ${failures.length} ${failures.length === 1 ? 'clip' : 'clips'}.`;
        run.retryable = true;
      }
    } catch (error) {
      signal.throwIfAborted();
      run.errorMessage = error instanceof AudioTranscriptionError ? error.message : 'The provider did not complete this run.';
      if (currentClip) run.results[currentClip] = { state: 'failed', errorMessage: run.errorMessage };
      run.state = Object.values(run.results).some(({ state }) => state !== 'failed') ? 'partial' : 'failed';
      run.retryable = error instanceof AudioTranscriptionError ? error.retryable : true;
    }
    run.elapsedMs = (run.elapsedMs ?? 0) + Math.round(performance.now() - started);
    await save();
  }
}
