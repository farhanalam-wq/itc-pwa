# Server-authoritative denoising implementation plan

Status: staging workflow verified. Production rollout and physical-device matrix pending.
Owner: API / audio pipeline
Scope: `apps/api`, `apps/field-pwa`, `apps/manager`, `packages/domain`, `packages/api-client`, `packages/contracts`, deployment configuration
Target: make every durably uploaded phone recording eligible for Pyannote + transcription + sales analysis without requiring real-time on-device DeepFilterNet inference

---

## 0. Implementation status

The recent commits implement Phases 0–5 and the automated part of Phase 6. The staging Modal app is deployed with cached DeepFilterNet3 0.5.6 weights and proxy authentication. The staging pipeline was exercised with synthetic microphone input on 4 December 2026.

- Contracts, repository methods, and the shared analysis transition graph: `d38fae3`, `a43dfd5`, `c1c0575`.
- `createApp` options object: `6b4e1ab`.
- Denoise provider, Modal client, FFmpeg preparation: `93125de`.
- Worker stages, retry/backoff, artifact precedence: `6abf8b7`.
- Upload trigger, transcript self-heal, `/analysis-audio/retry`: `e09f2b5`.
- Deployment configuration: `8703c11`.
- Modal DeepFilterNet app: `7bc076c`.
- Field PWA original-first capture and optional sidecar: `9ddecba`.
- Manager preparation states, playback gating, retry: `8ba5814`.
- Automated coverage and backfill script: `59cb617`, `8475976`.

The 60-second Chromium recording uploaded through a temporary Cloudflare HTTPS tunnel with device denoising off. With server denoising disabled, Manager kept the original playable and exposed audio-preparation retry. After enabling the provider, that retry produced a separate 48 kHz mono Opus artifact, 13 speaker turns, and completed conversation analysis. Manager played both versions and sought to the same transcript timestamp in each. The diarization input checksum matched the decoded analysis artifact. A separate 18-second recording was captured offline, uploaded on reconnect through the tunnel, and reached completed analysis automatically. Both source recordings were synthetic fixtures and processed in an isolated test database.

An isolated S3 run completed the same pipeline and verified both signed playback URLs in Manager. The authenticated Modal HTTP client also returned and checksum-verified the complete 590-second analysis copy in 41.2 seconds, with 11.0 seconds reported by the Modal worker. The 601-second test retained the original and stopped with `audio_too_large` before requesting any model inference.

Remaining rollout gates include the production API configuration and deploy, the physical-device matrix in §11.5, production backfill, and latency percentiles and queue-age telemetry.

---

## 1. Executive summary

The field PWA currently has to produce a complete 48 kHz denoised analysis copy **on the phone, in real time, while the phone is also recording the original, running an audio meter, writing OPFS/IndexedDB checkpoints, and applying echo cancellation**. When that live inference cannot keep up, the recording is still saved, but the analysis artifact is marked failed with `denoiser_overloaded` and the rest of the pipeline stops.

This plan moves denoising to the server as the **authoritative** source of the analysis artifact:

1. The phone records and uploads the original. That is the only mandatory capture responsibility.
2. When the original upload completes, the API enqueues a single durable audio pipeline job.
3. The pipeline prepares the original (decode, downmix, resample, duration validation), denoises it on Modal with DeepFilterNet3, stores the result as the existing `analysis` artifact, and then runs the existing Pyannote + OpenAI transcription + conversation-analysis flow.
4. The device-produced sidecar remains an optional fast path. If it is ready and uploaded, the server uses it and skips server denoising. If it is missing, overloaded, incomplete, or invalid, the server produces the artifact instead.
5. Pyannote still **never receives the original audio**. It receives only the server- or device-produced denoised artifact.

The user-visible result: a phone recording is never rejected or left unanalysed because the handset could not run DeepFilterNet in real time. The original remains safe and playable in every failure path.

---

## 2. Why the phone currently fails: `denoiser_overloaded`

### 2.1 The architectural change

Before the denoise pipeline landed (`663b6f5`, merged as `14ff41a` on 23 Nov), transcription read the original upload. After that change, `OpenAITranscriptionWorker.enqueue()` requires a complete denoised artifact:

- `recording.syncState === 'uploaded'`
- `recording.denoisedAnalysisAudio.state === 'ready'`
- `denoisedAnalysisAudio.sampleRateHz === 48_000`
- `denoisedAnalysisAudio.syncState === 'uploaded'`
- `denoisedAnalysisAudio.objectKey`, `.sha256`, `.mimeType`, `.durationSeconds > 0`

`apps/field-pwa/src/audio/deepfilter-session.ts` constructs the sidecar with `maxLoad: 0.55` (the library default is `0.7`). `@workadventure/noise-suppression@0.2.0` emits `denoiser_overloaded` only after **two consecutive two-second load windows** exceed that threshold. It is not a one-frame spike and not a crash. On a mid-range phone, two consecutive over-budget windows are the expected outcome when the following compete for the same CPU/thermal budget:

- the original `MediaRecorder`;
- the denoised `MediaRecorder`;
- the second `AudioContext` used for the input meter;
- 1-second OPFS/IndexedDB checkpoint writes;
- browser echo cancellation and audio graph resampling;
- background/system scheduling and thermal throttling.

That is why the artifact state ends as `failed` with `errorCode = 'denoiser_overloaded'`, why the API later reports `denoised_audio_unavailable`, and why the original remains playable while analysis never starts.

### 2.2 What is actually broken

The failure is not a DeepFilterNet bug and not a single overload spike. The architecture made **real-time phone inference a hard prerequisite for analysis**. Any transient handset condition therefore becomes a permanent analysis failure. Raising `maxLoad`, debouncing overload, or retrying the sidecar would only move the threshold; it would not remove the dependency.

### 2.3 What must remain true

- The original upload is durable and is never deleted or replaced by a denoised copy.
- The original is never sent to Pyannote.
- A partial or unvalidated artifact is never sent to Pyannote.
- A `ready` artifact is bound to the recording by `objectKey` + `sha256` and is immutable for that transcription attempt.
- Findings and transcripts remain linked to transcript evidence and confidence; demo fixtures stay synthetic.

---

## 3. Target architecture

```
Phone
  ├─ original MediaRecorder ──► chunk upload ──► API /v1/recordings/:id/audio/complete
  └─ optional DeepFilterNet sidecar ──► chunk upload ──► API /v1/recordings/:id/analysis-audio/complete
                                                          │
                                                          ▼
                                              Mongo recording + transcription_jobs
                                                          │
                                                          ▼
                                            Audio pipeline worker (durable lease)
                                                          │
                        ┌─────────────────────────────────┴──────────────────────────────┐
                        │                                                                │
             device artifact ready?                                          no usable artifact
                        │                                                                │
                        ▼                                                                ▼
             use device artifact                                      stage preparing
             (skip server denoise)                                    ffmpeg decode/downmix/resample
                        │                                              duration + format validation
                        │                                                        │
                        │                                                        ▼
                        │                                              stage denoising
                        │                                              Modal DeepFilterNet3
                        │                                              output 48 kHz mono Opus
                        │                                                        │
                        │                                                        ▼
                        │                                              store .analysis object
                        │                                              completeServerDenoisedAnalysisAudio
                        └───────────────────────────────┬────────────────────────────────┘
                                                        ▼
                                             stage diarizing (Pyannote)
                                                        ▼
                                             stage transcribing (OpenAI clips)
                                                        ▼
                                             conversation analysis
                                                        ▼
                                             manager dashboard
```

Key properties:

- One durable job per recording owns the whole audio pipeline.
- The job lease/heartbeat already implemented for transcription is reused; no second queue drain loop.
- Server denoising is idempotent by recording id and artifact hash.
- A device artifact that becomes ready while a server job is running wins only if it is complete and uploaded; the worker re-checks before overwriting.
- Once a server artifact is `ready`, it is authoritative. A late device upload must not replace it.

---

## 4. Contract and domain changes

### 4.1 `packages/domain/src/index.ts`

Extend the state and metadata types:

```ts
export type AnalysisState =
  | 'not_started'
  | 'preparing'
  | 'denoising'
  | 'transcribing'
  | 'analyzing'
  | 'ready'
  | 'error';

export type DenoisingState =
  | 'not_started'
  | 'queued'
  | 'initializing'
  | 'preparing'
  | 'denoising'
  | 'processing'
  | 'ready'
  | 'failed'
  | 'unsupported'
  | 'incomplete';

export type DenoiseSource = 'device' | 'server';

export interface DenoisedAnalysisAudio {
  state: DenoisingState;
  source?: DenoiseSource;
  syncState?: SyncState;
  objectKey?: string;
  mimeType?: string;
  byteLength?: number;
  sha256?: string;
  sampleRateHz?: number;
  durationSeconds?: number;
  model?: string;
  modelVersion?: string;
  errorCode?: string;
  errorMessage?: string;
  attempts?: number;
  updatedAt?: string;
}
```

Notes:

- `preparing`/`denoising` on `AnalysisState` let the manager show truthful progress instead of a generic `transcribing`.
- `queued`/`preparing`/`denoising` on `DenoisingState` distinguish server work from the existing device-local `initializing`/`processing` states.
- `source` tells the manager and diagnostics whether the artifact came from the phone or the server.
- `hasUploadedAnalysisAudio()` remains the single predicate for “a complete, uploaded, 48 kHz artifact exists”; do not weaken it.
- Add a helper for pipeline progress, for example:

```ts
export function isAnalysisAudioPending(recording: RecordingMetadata): boolean {
  const state = recording.analysisState;
  return state === 'not_started' || state === 'preparing' || state === 'denoising';
}
```

### 4.2 `packages/contracts` / `packages/api-client`

- Mirror the new `DenoisedAnalysisAudio` fields in the response/request schemas (`source`, `errorMessage`, `attempts`, `updatedAt`).
- Add `retryRecordingAnalysisAudio(recordingId): Promise<RecordingMetadata>` for the manager’s audio-preparation retry.
- Keep `DenoisedAnalysisAudioInput` limited to client-owned fields. The PWA must not be able to set `objectKey`, `syncState`, or `sha256`.
- Add an optional `deviceDenoiseErrorCode?: string` to the create-recording input if device diagnostics need to survive; do not reuse `denoisedAnalysisAudio.errorCode` for a terminal server outcome.

### 4.3 Mongo documents

`RecordingDocument` already stores `denoisedAnalysisAudio`. Add no new collection for denoising; keep one `transcription_jobs` document per recording and extend it.

`TranscriptionJob` additions:

```ts
stage?: 'preparing' | 'denoising' | 'diarizing' | 'transcribing';
analysisAudioSource?: 'device' | 'server';
denoiseJobId?: string;
denoiseModel?: string;
denoiseModelVersion?: string;
denoiseStartedAt?: string;
denoiseCompletedAt?: string;
nextAttemptAt?: string;
lastErrorStage?: 'preparing' | 'denoising' | 'diarizing' | 'transcribing';
```

`analysisAudioObjectKey` and `analysisAudioSha256` remain the immutable binding used by the worker. They are optional until an artifact exists.

---

## 5. API surface changes

### 5.1 `apps/api/src/app.ts`

#### `POST /v1/recordings/:recordingId/audio/complete`

After `repository.completeRecording()` succeeds and staging is removed, always call:

```ts
await scheduleTranscription(completed.id);
```

This is the primary trigger. It must not require `denoisedAnalysisAudio` to exist.

The existing behavior of returning the stored recording is preserved. If `syncState === 'uploaded'` already, also schedule (idempotent) rather than returning immediately without touching the queue.

#### `POST /v1/recordings/:recordingId/analysis-audio/complete`

Keep the device fast path. After a device artifact is finalized:

- if a server artifact is already `ready`, do not replace it; return the recording with the server artifact;
- otherwise schedule the pipeline as today.

Add an early check:

```ts
if (recording.denoisedAnalysisAudio?.source === 'server'
    && recording.denoisedAnalysisAudio.state === 'ready'
    && recording.denoisedAnalysisAudio.syncState === 'uploaded') {
  return recording;
}
```

#### `GET /v1/recordings/:recordingId/transcript`

Remove the `if (denoisedArtifactFor(recording))` gate before `scheduleTranscription`. Any uploaded original is eligible for the pipeline. The GET remains a self-heal path.

#### `POST /v1/recordings/:recordingId/transcript/retry`

- Do not return `409 denoised_audio_unavailable` when the artifact is missing.
- If no job exists, `enqueue` with `stage: 'preparing'`.
- If the job failed, reset both the transcription and denoise fields and retry.
- If the job is `queued` but waiting on backoff, `runNext` will respect `nextAttemptAt`; the route may return the current transcript state immediately.

#### `POST /v1/recordings/:recordingId/transcript/reprocess`

- Allow reprocessing when there is no artifact, or when the artifact is server-owned and changed.
- Clear `denoiseJobId`, `denoiseStartedAt`, `nextAttemptAt`, `analysisAudioObjectKey`, and `analysisAudioSha256` so the pipeline can re-prepare.
- Preserve the rule that a legacy completed transcript can be upgraded to diarized turns.

#### New `POST /v1/recordings/:recordingId/analysis-audio/retry`

Admin-authenticated, manager-origin checked, and rate-limited like the transcript routes. It:

1. verifies the original is uploaded;
2. clears a terminal server-denoise failure on the recording;
3. resets the transcription job to `state: 'queued'`, `stage: 'preparing'`, attempts 0, and `nextAttemptAt` removed;
4. kicks `runTranscriptionAndAnalysis`.

This lets the manager distinguish “retry audio preparation” from “retry transcription”.

#### `conversationAnalysisFor()`

Replace the permanent `denoised_audio_unavailable` branch. A recording with no artifact but a queued/preparing job should return the ordinary empty analysis state, not a terminal error. Terminal copy belongs to the job/recording `analysisState === 'error'` and its `errorCode`.

### 5.2 `apps/api/src/index.ts`

- Read denoise configuration at startup.
- Construct a `ServerDenoiseClient` (Modal) and pass it to the worker.
- Keep the existing startup drain and 60-second interval. Extend the drain to enqueue every uploaded recording without a job, not only recordings with a ready artifact.
- Add a startup log line that states whether server denoising is configured.

### 5.3 `createApp` signature

`createApp` currently takes ten positional parameters. Adding denoise wiring as an eleventh would make mis-ordering likely. Convert it to an options object **before** adding the new dependency:

```ts
export interface CreateAppOptions {
  repository?: RecordingRepository;
  uploads?: S3RecordingUploads;
  transcripts?: ManualTranscriptRepository;
  localStorage?: LocalRecordingStorage;
  recordingStorage?: RecordingObjectStorage;
  adminAuth?: AdminAuthService;
  transcriptionWorker?: OpenAITranscriptionWorker;
  transcriptionJobs?: TranscriptionJobRepository;
  conversationAnalyses?: MongoConversationAnalysisRepository;
  conversationAnalysisWorker?: ConversationAnalysisWorker;
}

export function createApp(options: CreateAppOptions = {}) { ... }
```

Update `index.ts` and all API tests. This is a mechanical refactor and should land as its own commit before the behavioral change.

---

## 6. Durable pipeline worker

### 6.1 Extend the existing worker, not a second queue

`OpenAITranscriptionWorker` already owns:

- durable `transcription_jobs` state;
- claim/lease/heartbeat;
- startup and post-upload draining;
- failure codes and manual retry;
- the transition to conversation analysis.

Extending it keeps one lease and one source of truth. Rename the class later if desired (`AudioPipelineWorker`), but do not split the queue for this change.

### 6.2 New dependency: `DenoiseProvider`

Create `apps/api/src/services/denoise.ts`:

```ts
export interface PreparedDenoiseInput {
  recordingId: string;
  bytes: Uint8Array;
  mimeType: string;
  durationSeconds: number;
  sha256: string;
}

export interface DenoiseResult {
  bytes: Uint8Array;
  mimeType: string;          // audio/ogg (Opus) for the default inline transport
  sha256: string;
  byteLength: number;
  durationSeconds: number;
  sampleRateHz: 48_000;
  model: string;             // DeepFilterNet3
  modelVersion: string;      // pinned package/model version
  jobId: string;
}

export interface DenoiseProvider {
  run(input: PreparedDenoiseInput, options: {
    resumeJobId?: string;
    onJobId?: (jobId: string) => Promise<void> | void;
    signal?: AbortSignal;
  }): Promise<DenoiseResult>;
}
```

`readDenoiseConfig()` reads:

```
MODAL_DENOISE_URL
MODAL_DENOISE_KEY
MODAL_DENOISE_SECRET
SERVER_DENOISE_ENABLED
SERVER_DENOISE_MAX_ATTEMPTS
SERVER_DENOISE_MAX_INPUT_BYTES
```

Validation mirrors `readModalDiarizationConfig()`: HTTPS, `*.modal.run`, no credentials/query/fragment, path `/`.

If `SERVER_DENOISE_ENABLED=false` or the Modal variables are absent, inject a `DisabledDenoiseProvider` that throws `DenoiseError('server_denoise_not_configured', retryable: false)`. Local development can still use the device sidecar; production configuration requires the Modal variables (Section 12).

### 6.3 Stage machine

`TranscriptionJob.stage` becomes the durable stage marker:

| Stage | Meaning | `analysisState` |
| --- | --- | --- |
| `preparing` | read original, ffmpeg decode/downmix/resample, duration and format checks | `preparing` |
| `denoising` | Modal DeepFilterNet3 job, store artifact | `denoising` |
| `diarizing` | ffmpeg decode artifact to 16 kHz PCM, Pyannote via Modal | `transcribing` |
| `transcribing` | OpenAI clip transcription | `transcribing` |

The worker must checkpoint each transition with `jobs.checkpoint()` so a crashed process resumes at the right stage. `denoiseJobId` is checkpointed immediately after Modal submission so a restart resumes polling rather than submitting a duplicate job.

### 6.4 `runNext()` pseudo-code

```ts
const job = await jobs.claimNext(recordingId); // respects nextAttemptAt
if (!job) return notReadyOrBusy();

const recording = await recordings.getRecording(job.recordingId);
if (!isStoredOriginal(recording)) {
  return failTerminal('original_audio_unavailable');
}

let artifact = artifactFor(recording); // device or server, only if complete + uploaded

if (!artifact) {
  await recordings.transitionAnalysisState(recording.id, 'preparing');
  await checkpoint({ stage: 'preparing', analysisAudioSource: 'server' });

  const prepared = await preparer.prepare(recording, signal);
  // ffmpeg decode -> 48 kHz mono, enforce <= 600 s and > 0 ms,
  // reject undecodable input, hash the prepared bytes.

  await recordings.transitionAnalysisState(recording.id, 'denoising');
  await checkpoint({ stage: 'denoising' });

  const denoised = await denoise.run(prepared, {
    resumeJobId: job.denoiseJobId,
    onJobId: (id) => checkpoint({ denoiseJobId: id }),
    signal
  });

  // A device artifact may have finished while Modal was working.
  const latest = await recordings.getRecording(recording.id);
  if (isUsableDeviceArtifact(latest)) {
    artifact = artifactFor(latest);
    await checkpoint({
      analysisAudioSource: 'device',
      analysisAudioObjectKey: artifact.objectKey,
      analysisAudioSha256: artifact.sha256
    });
  } else {
    const stored = await storage.putFinal({
      id: recording.id,
      startedAt: recording.startedAt,
      mimeType: denoised.mimeType,
      bytes: denoised.bytes,
      artifact: 'analysis'
    });
    const completed = await recordings.completeServerDenoisedAnalysisAudio(recording.id, stored, {
      durationSeconds: denoised.durationSeconds,
      sampleRateHz: 48_000,
      model: denoised.model,
      modelVersion: denoised.modelVersion
    });
    if (!completed) {
      await storage.deleteFinal(stored.objectKey, stored.driver).catch(() => undefined);
      throw new DenoiseError('denoise_metadata_conflict', true);
    }
    artifact = { objectKey: stored.objectKey, sha256: stored.sha256 };
    await checkpoint({
      analysisAudioSource: 'server',
      analysisAudioObjectKey: artifact.objectKey,
      analysisAudioSha256: artifact.sha256
    });
  }
} else {
  await checkpoint({
    analysisAudioSource: recording.denoisedAnalysisAudio?.source ?? 'device',
    analysisAudioObjectKey: artifact.objectKey,
    analysisAudioSha256: artifact.sha256
  });
}

const bound = await jobs.get(recording.id);
const bytes = await storage.readFinal(bound.analysisAudioObjectKey, recording.storageDriver);
await recordings.transitionAnalysisState(recording.id, 'transcribing');
const result = await diarized.transcribe({
  job: bound,
  bytes,
  mimeType: bound.mimeType,
  expectedDurationSeconds: bound.durationSeconds,
  provider,
  signal,
  checkpoint: (stage, diarization) => checkpoint({ stage, diarization })
});
// markCompleted + transitionAnalysisState('ready') as today
```

Important ordering:

1. `preparing` runs **before** any Modal call, so an unsupported/oversized original fails cheaply and never consumes GPU time.
2. The artifact is stored **before** the job binding is checkpointed. If the process dies between the two, the next run re-reads the recording, finds the complete server artifact, and skips re-denoising.
3. The device-artifact re-check happens **before** `putFinal`, so a successful phone sidecar is not overwritten.
4. Pyannote is reached only after `isUsableArtifact()` passes on the bound artifact.

### 6.5 `preparing` implementation

Add `apps/api/src/services/denoise-audio.ts` (or extend `diarization-audio.ts`) with a pure function:

```ts
export interface PreparedAudio {
  bytes: Uint8Array;       // 48 kHz mono Opus, 96 kbps, or 48 kHz mono WAV for tests
  mimeType: string;
  durationSeconds: number;
  sha256: string;
}

export async function prepareOriginalForDenoise(
  input: { bytes: Uint8Array; mimeType: string },
  signal: AbortSignal
): Promise<PreparedAudio>
```

Implementation:

- Reuse the `demuxers` map from `diarized-transcription.ts` so format support is consistent.
- `ffmpeg -nostdin -hide_banner -loglevel error -protocol_whitelist file -f <demuxer> -i input -map 0:a:0 -ac 1 -ar 48000 -c:a libopus -b:a 96k -f ogg output`.
- Enforce `decodedDuration <= MAX_TRANSCRIBABLE_RECORDING_SECONDS`; do **not** silently truncate. Throw `DenoiseError('audio_too_large', false)`.
- Reject empty/near-empty audio with `empty_audio`.
- Compute `sha256` over the prepared bytes and return the decoded duration from ffprobe or from the ffmpeg output length.
- Keep the temp directory cleanup in `finally`, matching `decodeRecording()`.

Sending a 96 kbps mono Opus copy (about 7.2 MB for 10 minutes) keeps the Modal request far below the existing 19.2 MB PCM cap and avoids the 57.6 MB raw-PCM problem. The server artifact is a 64 kbps mono Opus copy (about 4.8 MB for 10 minutes), which can be returned inline and also decodes cleanly through the existing `audio/ogg` demuxer.

### 6.6 Retry policy

Current behavior marks **any** error as terminal and requires a manual retry. Split the outcomes:

| Error class | Examples | Action |
| --- | --- | --- |
| Transient denoise | Modal 503, poll timeout, connection reset, function timeout, storage 5xx | schedule retry with backoff |
| Permanent input | unsupported format, undecodable audio, duration > 600 s, empty audio | terminal `failed` |
| Artifact mismatch | decoded duration outside tolerance, server/device hash conflict | terminal `failed` after re-check |
| Provider not configured | missing Modal env | terminal `server_denoise_not_configured` |
| Lease lost | checkpoint returns false | abort; next worker reclaims |

Backoff: 30 s, 2 min, 8 min, 30 min, then terminal. Default `SERVER_DENOISE_MAX_ATTEMPTS=5`.

Add `TranscriptionJobRepository.scheduleRetry(recordingId, attempt, update, nextAttemptAt)`:

```ts
{ $set: {
    state: 'queued',
    nextAttemptAt,
    attempts: attempt,          // claimNext increments or uses attempts+1
    errorCode,
    errorMessage,
    retryable: true,
    updatedAt: now
  },
  $unset: { processingStartedAt: '' }
}
```

`claimNext()` must add `nextAttemptAt: { $lte: now }` to the claim query (or treat a missing value as eligible). On retry, keep `stage` at `preparing`/`denoising` so the manager can show “retrying”, but set `denoisedAnalysisAudio.state = 'queued'` and `errorCode` for diagnostics. Only set `analysisState = 'error'` when retries are exhausted or the failure is permanent. This prevents a transient Modal outage from showing as a permanent recording failure.

### 6.7 Artifact precedence

- A **complete device artifact** (`source` absent or `device`, `state === 'ready'`, `syncState === 'uploaded'`, valid object key/hash) is eligible and skips server denoise.
- A **failed/incomplete device artifact** (`failed`, `unsupported`, `incomplete`, or missing upload) is not eligible. The server produces the artifact. The device error is retained as diagnostics only.
- A **server artifact** (`source === 'server'`, complete) is authoritative. Late device uploads must not replace it.
- If both become ready concurrently, the first complete artifact wins. The worker’s pre-store re-check and the repository CAS queries enforce this.

Implementation detail: tighten `completeDenoisedAnalysisAudio()` so it does not overwrite a complete server artifact:

```ts
query['$or'] = [
  { 'denoisedAnalysisAudio.source': { $ne: 'server' } },
  { 'denoisedAnalysisAudio.state': { $ne: 'ready' } }
];
```

Add a new repository method rather than overloading the device one:

```ts
completeServerDenoisedAnalysisAudio(
  id: string,
  stored: StoredObjectMetadata,
  metadata: {
    durationSeconds: number;
    sampleRateHz: 48_000;
    model: string;
    modelVersion: string;
  }
): Promise<RecordingMetadata | undefined>
```

It writes the full artifact object with `state: 'ready'`, `source: 'server'`, `syncState: 'uploaded'`, and CAS conditions on `id`, `syncState: 'uploaded'`, and the absence of a complete server artifact.

### 6.8 MongoDB query changes

`findRecordingsWithoutTranscription()` currently requires a ready artifact. Change it to find uploaded recordings with **no pipeline job**, regardless of artifact state:

```ts
{ $match: { syncState: 'uploaded', objectKey: { $type: 'string' } } }
{ $lookup: { from: 'transcription_jobs', localField: 'id', foreignField: 'recordingId', as: 'jobs' } }
{ $match: { 'jobs.0': { $exists: false } } }
```

Rename it to `findRecordingsWithoutPipelineJob()` and update `DemoRecordingRepository` and `index.ts`.

Add indexes:

```ts
db.collection('transcription_jobs').createIndex({ state: 1, nextAttemptAt: 1, updatedAt: 1 });
db.collection('recordings').createIndex({ syncState: 1, 'denoisedAnalysisAudio.state': 1 });
```

`transitionAnalysisState()` must accept the new states and be idempotent. Recommended graph:

```ts
const allowedFrom: Record<AnalysisState, AnalysisState[]> = {
  not_started: [],
  preparing: ['not_started', 'error', 'preparing'],
  denoising: ['preparing', 'error', 'denoising'],
  transcribing: ['not_started', 'preparing', 'denoising', 'error', 'ready', 'transcribing'],
  analyzing: ['transcribing', 'error', 'analyzing'],
  ready: ['transcribing', 'analyzing', 'ready'],
  error: ['preparing', 'denoising', 'transcribing', 'analyzing']
};
```

Treat `matchedCount === 1` with the same state as success, not only `modifiedCount === 1`.

---

## 7. Modal DeepFilterNet service

### 7.1 New app location

Add `apps/api/denoise/`:

```
apps/api/denoise/modal_app.py
apps/api/denoise/denoise.py
apps/api/denoise/requirements.txt
```

Keep it separate from `apps/api/pyannote/` so the Pyannote model image, GPU selection, and timeout are not coupled to a new model stack.

### 7.2 Model and image

- App name: `itc-denoise-staging`.
- Model: DeepFilterNet3 0.5.6, cached in a Modal Volume `itc-denoise-staging-models` mounted at `/model-weights`.
- Image: Debian slim, Python 3.11, `ffmpeg`, `git`, pinned `torch`/`torchaudio`, `deepfilternet`, `numpy`, and `soundfile`.
- GPU: `L4`/`A10` with `max_containers=2`, `scaledown_window=60`, timeout 600 s.
- Do not rely on an unpinned `pip install deepfilternet`; the model download and package API must be reproducible.
- Add a `download_model()` build function that initializes DeepFilterNet once, writes the cached model into the volume, commits it, and prints the resolved version. Deploy only after the download function succeeds.

### 7.3 Protocol

Mirror the existing Pyannote app’s authenticated asynchronous job pattern:

- `POST /jobs`
  - `Content-Type: application/octet-stream`
  - body: prepared encoded audio (Opus/OGG or the original encoded bytes)
  - headers: `X-Audio-Mime-Type`, `X-Expected-Duration-Seconds`
  - enforce `MAX_INPUT_BYTES` (default 26 MB) while streaming
  - spawn `Denoiser().run.spawn.aio(audio_bytes, mime_type)`
  - store the job id in `issued_jobs`
  - return `202 { jobId }`
- `GET /jobs/{jobId}`
  - return `{ state: 'processing' }` or `{ state: 'completed', result: { audioSha256, byteLength, durationMs, sampleRateHz, model, modelVersion, mimeType } }` or `{ state: 'failed', error: { code, message, retryable } }`
  - never return the audio bytes on a status poll
- `GET /jobs/{jobId}/audio`
  - return the decoded audio bytes with `Content-Type: audio/ogg`
  - read the stored function result via `modal.FunctionCall.from_id(jobId).get.aio(timeout=0)` and base64-decode the payload
- Validate `jobId` with the same `fc-[A-Za-z0-9_-]{8,96}` pattern.
- Reject unknown/expired jobs, function timeouts, and Modal connection errors with the same retryable/non-retryable distinction as the Pyannote app.

### 7.4 Processing

Inside `Denoiser.run(audio_bytes, mime_type)`:

1. Decode to 48 kHz mono signed 16-bit PCM with `ffmpeg -i pipe:0 -ac 1 -ar 48000 -f s16le pipe:1`.
2. Reject empty/decode-failed input with `invalid_audio` (non-retryable).
3. Initialize/reuse `init_df()` for DeepFilterNet3.
4. Convert PCM to a float tensor, run `enhance(model, df_state, audio)`.
5. Encode the enhanced audio to 48 kHz mono Opus at 64 kbps with `libopus` in an OGG container.
6. Compute `sha256`, `byteLength`, and `durationMs`.
7. Return the base64 payload plus metadata.

Add a hard output guard (for example 8 MB) and fail with `denoise_output_too_large` rather than letting a proxy/result limit truncate the artifact. If a future recording length or format exceeds the inline transport, switch to the S3/presigned handoff described in Section 14; do not silently cut audio.

### 7.5 Client

`apps/api/src/services/modal-denoise.ts`:

- `ModalDenoiseClient implements DenoiseProvider`.
- `submit()` posts the prepared bytes and returns the job id.
- `poll()` uses the same 2 s interval and 12–15 minute deadline as `ModalDiarizationClient`.
- `download()` fetches `/jobs/{jobId}/audio`, verifies `sha256` and `byteLength` from the status result, and returns the bytes.
- `run()` supports `resumeJobId` and `onJobId`, so the worker can resume after a restart.
- Treat ambiguous submission outcomes conservatively: do not submit a second job blindly. If the worker restarts without a checkpointed job id, it may submit again; server-side idempotency by recording id is preferable but not required for correctness because the artifact CAS prevents duplicate bindings.

---

## 8. Field PWA changes

### 8.1 Default behavior: original-first capture

The primary reliability fix is to stop making the analysis artifact a capture prerequisite.

- On the Record gesture, start the original `MediaRecorder` immediately after microphone permission and the existing audio-context resume. Do not wait for DeepFilterNet initialization.
- Remove the 120-second preparation gate from the critical path.
- Keep the existing explicit stop/pause/duration handling and original chunk checkpoints.
- If the device-denoise feature flag is off (recommended default), do not start the second recorder or the second `AudioContext` at all. This removes the CPU/thermal contention that produces `denoiser_overloaded`.
- If the flag is on, initialize DeepFilterNet in the background and attach only if it is `ready` within a short window after the original starts (for example 1.5 s). If it is not ready, skip the sidecar silently; the server will denoise. Never block or delay the original.

Add an env flag:

```
VITE_DEVICE_DENOISE=off   # default
VITE_DEVICE_DENOISE=optional
```

`off` should be the production default until server denoising has been verified on the handset fleet.

### 8.2 Sidecar failure copy and state

`apps/field-pwa/src/main.tsx` currently shows:

> The original recording is safe, but a complete denoised analysis copy is unavailable. Pyannote will not receive the original audio for this recording.

That copy is now misleading. Replace it with:

> Recording saved. The analysis copy will be prepared on the server.

For an optional sidecar failure, record the local diagnostic (for example `deviceDenoiseErrorCode`) but do not present the recording as analysis-ineligible.

### 8.3 Metadata registration

`apps/field-pwa/src/sync/metadata-registration.ts` currently sends:

```ts
denoisedAnalysisAudio: {
  state: denoisedReady ? 'ready' : 'failed' | 'unsupported' | 'incomplete',
  ...(denoisedReady ? { ... } : { errorCode: ... })
}
```

Change it to:

- send the full `denoisedAnalysisAudio` object only when `denoisedReady`;
- otherwise omit `denoisedAnalysisAudio` entirely, or send `{ state: 'not_started', source: 'device' }`;
- keep the device error as `deviceDenoiseErrorCode` if diagnostics are desired.

The API must be tolerant of old clients that still send `state: 'failed'`; it treats that as “no usable artifact” and proceeds with server denoising.

### 8.4 Upload flow

`apps/field-pwa/src/sync/audio-upload.ts`:

- Always upload the original and call `/audio/complete`.
- Upload the analysis sidecar only if it is locally complete and `ready`.
- Never fail the original upload because the sidecar is missing.
- The `/audio/complete` response now means “original stored; analysis will be prepared”. Surface that in the progress UI.
- If the sidecar upload fails, leave the original uploaded and let the server pipeline run. Do not call `markDenoisedAudioUnavailable` in a way that blocks registration.

### 8.5 History and local status

Add an optional local field `serverAnalysisState?: AnalysisState` set from the `/audio/complete` response and refreshed on app start for uploaded recordings when online. In History:

- before upload: “On this phone” / “Queued for upload”;
- after original upload: “Stored on server · analysis queued”;
- if the recording is old and the API reports `analysisState === 'error'`: “Stored on server · analysis needs attention”;
- never show a phone-side denoise failure as the reason analysis will not run.

This is a UX improvement, not a correctness requirement. The manager remains the authoritative place to inspect analysis progress.

### 8.6 Qualification cache

The device qualification fingerprint hashes the `src` tree, so every deploy invalidates the cached qualification. With the sidecar disabled by default, this no longer risks the first long take after a deploy. If `VITE_DEVICE_DENOISE=optional` is enabled later:

- do not gate capture on qualification;
- treat qualification failure as “skip sidecar”, not “analysis unavailable”;
- keep `loadReportAfterMs: 0` on a cache hit and avoid re-running the 12-second report during a live take.

---

## 9. Manager changes

### 9.1 Analysis state labels

`apps/manager/src/main.tsx` currently maps five states. Extend `analysisStateDetails`:

| State | Label | Detail |
| --- | --- | --- |
| `not_started` | Waiting to prepare audio | The recording is stored; audio preparation has not started. |
| `preparing` | Preparing audio | The server is decoding and validating the original recording. |
| `denoising` | Removing background noise | DeepFilterNet is preparing the analysis copy. |
| `transcribing` | Transcribing | The denoised audio is being diarized and transcribed. |
| `analyzing` | Building sales analysis | The transcript is being turned into evidence-linked findings. |
| `ready` | Transcript ready | Transcript text is available from the prepared analysis audio. |
| `error` | Audio preparation failed / Transcription failed | Use the job `errorCode` to choose the exact copy. |

### 9.2 Remove the “no artifact equals unavailable” assumption

`apps/manager/src/main.tsx` and `apps/manager/src/conversation-analysis.tsx` use `hasUploadedAnalysisAudio(recording)` to decide whether to show “Sales analysis unavailable”. That conflates “not prepared yet” with “will never be prepared”.

Replace it with:

- `recording.analysisState === 'error'` → terminal failure copy, driven by `errorCode`;
- `recording.analysisState` in `not_started`/`preparing`/`denoising` → waiting/preparing copy;
- `recording.analysisState` in `transcribing`/`analyzing` → progress copy;
- `hasUploadedAnalysisAudio(recording)` → only used to enable the denoised playback tab.

### 9.3 Playback

`loadCaptureAudio()` already supports `artifact: 'original' | 'denoised'`. While the server is preparing the artifact:

- keep the original tab enabled;
- disable the denoised tab with a tooltip (“The denoised copy is being prepared”);
- enable it as soon as the recording metadata shows a complete artifact.

### 9.4 Retry actions

- For `analysisState === 'error'` with `errorCode` in `denoise_*`, `server_denoise_*`, `original_audio_*`, or `audio_too_large`: show **Retry audio preparation**. It calls the new `/analysis-audio/retry` route.
- For transcription/provider errors: keep **Retry transcription**.
- For an over-limit recording (`audio_too_large`): do not offer a retry that cannot succeed. Explain the 10-minute limit and keep the original playable.
- Show the artifact source: “Prepared on device” or “Prepared on server”.

### 9.5 Filters and counts

New `AnalysisState` values flow into list filters and dashboard counts. Update:

- the filter options and query serialization in `apps/manager/src/main.tsx`;
- any `Record<AnalysisState, ...>` maps so TypeScript catches missing keys;
- API query validation in `apps/api/src/app.ts` (`analysisStateSchema`);
- tests that assert exact state strings.

---

## 10. Failure and retry matrix

| Condition | Detection | Artifact | `analysisState` | Job result | Manager copy |
| --- | --- | --- | --- | --- | --- |
| Original not uploaded | `syncState !== 'uploaded'` or missing `objectKey` | none | `error` | `original_audio_unavailable`, non-retryable | Original unavailable; re-upload/re-record |
| Original undecodable | ffmpeg exit != 0 | none | `error` | `unsupported_audio_format`, non-retryable | Audio could not be decoded |
| Original > 600 s | decode duration check | none | `error` | `audio_too_large`, non-retryable | Recording exceeds the 10-minute limit |
| Empty audio | decoded length < 1 ms | none | `error` | `empty_audio`, non-retryable | No usable speech detected |
| Modal unavailable/5xx/timeout | client error | none | stays `denoising` | retry with backoff | Preparing audio — retrying |
| Modal permanent model failure | function error | none | `error` after retries | `denoise_failed`, retryable false | Audio preparation failed |
| Output too large | Modal guard | none | `error` | `denoise_output_too_large`, non-retryable | Needs operator attention |
| Storage write failure | `putFinal` throws | none | stays `denoising` | retry | Preparing audio — retrying |
| DB conflict after store | CAS returns undefined | deletes stored object | stays `denoising` | retry | Preparing audio — retrying |
| Duration mismatch | decoded artifact duration outside tolerance | artifact deleted/not bound | `error` | `denoised_audio_duration_mismatch`, non-retryable | Audio copy did not match the recording |
| Device artifact invalid | decode/duration check on device artifact | falls back to server denoise once | `preparing` | continues | Preparing audio |
| Lease lost | `checkpoint` false | unchanged | unchanged | abort; reclaim | No user-visible change |
| Server artifact already ready | re-read before store | keeps server artifact | `transcribing` | skips denoise | Progress |
| Device artifact ready mid-job | re-read before store | keeps device artifact | `transcribing` | skips server store | Progress |

Retry classification lives in `DenoiseError`:

```ts
export class DenoiseError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean
  ) { super(message); }
}
```

The worker must not reuse `AudioTranscriptionError` for denoise failures; the manager needs to distinguish them.

---

## 11. Tests

### 11.1 API unit/integration

Add or extend:

- `apps/api/src/services/denoise-audio.test.ts`
  - decode a small WebM/WAV fixture;
  - verify 48 kHz mono output, duration, hash;
  - reject an unsupported container;
  - reject > 600 s without truncation;
  - reject empty audio.
- `apps/api/src/services/modal-denoise.test.ts`
  - submit returns a job id;
  - 429/5xx polling retries;
  - completed status downloads and verifies hash;
  - failed status maps retryable/non-retryable;
  - resume by job id;
  - rejects a mismatched hash/size.
- `apps/api/src/services/openai-transcription-worker.test.ts` (or a new pipeline worker test with a fake `DenoiseProvider`)
  - original uploaded, no artifact → preparing → denoising → artifact stored → transcript completed;
  - device artifact ready → server denoise not called;
  - device artifact failed → server denoise called;
  - transient denoise failure → `queued` + `nextAttemptAt`, then success;
  - exhausted retries → `analysisState: 'error'`, no Pyannote call;
  - permanent input failure → `analysisState: 'error'`, no Modal call;
  - server artifact ready but job has a stale artifact binding → safe failure/reprocess;
  - device artifact becomes ready during Modal → device artifact wins, server result not stored;
  - lease lost mid-denoise → no duplicate completed artifact.
- `apps/api/src/app-analysis-audio.test.ts` / a new route test
  - `/audio/complete` enqueues the pipeline without a denoised artifact;
  - `/analysis-audio/complete` still works for a device artifact and does not replace a server artifact;
  - `GET /transcript` self-heals a recording without an artifact;
  - `POST /transcript/retry` works with no artifact;
  - `POST /analysis-audio/retry` resets a terminal denoise failure;
  - manager-origin and admin checks still apply.
- Repository tests:
  - `completeServerDenoisedAnalysisAudio` CAS behavior;
  - `completeDenoisedAnalysisAudio` does not overwrite a server artifact;
  - `findRecordingsWithoutPipelineJob` includes recordings without artifacts and excludes ones with jobs;
  - `transitionAnalysisState` accepts the new graph and is idempotent;
  - `claimNext` respects `nextAttemptAt`.

### 11.2 Field PWA

- `apps/field-pwa/tests` additions:
  - original capture starts without waiting for DeepFilterNet;
  - sidecar disabled by default;
  - sidecar failure does not prevent original upload or metadata registration;
  - registration omits a failed artifact (or sends `not_started`);
  - `/audio/complete` is always called;
  - History copy says analysis is queued on the server.
- Keep the existing audio lifecycle tests passing.

### 11.3 Manager

There are currently no manager tests. At minimum:

- add a pure mapping test for `analysisStateDetails` and terminal vs pending copy;
- verify the denoised playback tab is disabled while preparing and enabled when ready;
- verify the retry action chooses audio-preparation vs transcription based on `errorCode`.

### 11.4 Commands

Run after implementation:

```bash
bun run typecheck
cd apps/api && bun test src
cd apps/field-pwa && bun test tests
bun run build
```

If `@workadventure/noise-suppression` is not installed in a checkout, the field PWA typecheck may still be blocked by that pre-existing workspace issue. Do not mask it; either install the dependency or keep the sidecar code behind a feature flag that does not require the package at the default build path.

### 11.5 Device verification matrix

Test on at least one iOS Safari device and one Android Chrome device:

1. Record 60 s with device denoise off → original uploads → manager shows preparing → transcript and analysis appear.
2. Record 9–10 minutes with device denoise off → server artifact is produced within the timeout → transcript appears.
3. Record with device denoise optional and force an overload → original uploads, server denoise runs, manager does not show a terminal failure.
4. Record with a successful device sidecar → manager shows “Prepared on device”; server denoise is skipped.
5. Airplane mode capture → original queued locally → reconnect → upload → server pipeline.
6. Background/screen lock during capture → original preserved per the existing recovery flow; no silent partial analysis.
7. Delete a recording while denoise is running → object cleanup and job deletion remain safe.
8. Manager plays original and denoised audio; timestamps and transcript seek align.
9. Retry audio preparation after a forced Modal outage → eventually succeeds.
10. Over-limit recording → clear terminal message, original playable, no Pyannote/OpenAI spend.

---

## 12. Configuration and deployment

### 12.1 API environment

`.env.production.example`, `compose.yml`, and `deploy.sh`:

```
MODAL_DENOISE_URL=https://your-workspace--itc-denoise-staging-api.us-east.modal.run
MODAL_DENOISE_KEY=wk-...
MODAL_DENOISE_SECRET=ws-...
SERVER_DENOISE_ENABLED=true
SERVER_DENOISE_MAX_ATTEMPTS=5
SERVER_DENOISE_MAX_INPUT_BYTES=27262976
```

`compose.yml` should require the three Modal variables with `:?` in production, matching the existing Pyannote variables. `deploy.sh` must include them in its required-variable loop.

`apps/api/src/index.ts` startup:

- require `MONGODB_URI`, `OPENAI_API_KEY`, FFmpeg as today;
- read denoise config;
- if `SERVER_DENOISE_ENABLED=true` and Modal config is missing, fail fast with a clear message;
- if disabled, log a warning that server denoising is unavailable and only device artifacts can be transcribed.

### 12.2 Docker

The API image already installs FFmpeg. No new system package is required for the API. The Modal image installs its own FFmpeg.

### 12.3 Modal deployment

Document in `docs/openai-transcription-setup.md` (or a new `docs/server-denoising-setup.md`):

```bash
modal run apps/api/denoise/modal_app.py::download_model
modal deploy apps/api/denoise/modal_app.py
```

Then set the returned app URL and proxy key/secret in the deployment environment.

### 12.4 Cost and capacity

- DeepFilterNet3 on an L4/A10 for 10-minute audio should complete well under the 600 s function timeout; measure and record p50/p95 inference time.
- `max_containers=2` bounds concurrent GPU spend. The worker processes one job at a time per API instance; multiple API instances share the Mongo lease, so global concurrency is bounded by the number of workers and Modal containers.
- Add a basic queue-age metric/log line: recording id, stage, attempt, elapsed time. Do not log audio bytes or transcript text.

---

## 13. Rollout and backfill

### Phase 0 — Contracts and refactor (no behavior change)

- Extend domain/contracts types.
- Convert `createApp` to an options object.
- Add repository methods and indexes.
- Add tests for the new state graph and CAS behavior.

Gate: typecheck and existing tests pass; no recording behavior changes.

### Phase 1 — Modal denoise service

- Add `apps/api/denoise`.
- Deploy to staging.
- Verify with a synthetic 48 kHz fixture and a real 10-minute sample.
- Record model version and inference timings.

Gate: authenticated submit/poll/download works; output duration matches input within tolerance.

### Phase 2 — API pipeline

- Add `DenoiseProvider`, `ModalDenoiseClient`, `prepareOriginalForDenoise`.
- Extend the worker with `preparing`/`denoising`.
- Trigger from `/audio/complete`, transcript GET, retry, and startup drain.
- Add automatic retry/backoff.
- Keep the device fast path.

Gate: a recording with no device artifact flows end-to-end to transcript and conversation analysis in staging. The original is never sent to Pyannote (verify by hashing/logging the Modal diarization input).

### Phase 3 — Backfill

- Deploy the API. The startup drain now picks up uploaded recordings without a job.
- Add `apps/api/src/scripts/backfill-server-denoise.ts` with `--dry-run`, `--limit`, and `--recording-id` flags for controlled backfill of legacy failures.
- Reset old jobs whose terminal error was `denoised_audio_unavailable` and which have a stored original, then enqueue them at `stage: 'preparing'`.
- Throttle the backfill (for example batches of 25 with a pause) to avoid a Modal cost spike.

Gate: the known failed recording (`c9b7cc35-…`) and a sample of other `denoiser_overloaded` recordings produce transcripts; manager no longer shows a permanent missing-audio error.

### Phase 4 — Field PWA

- Default `VITE_DEVICE_DENOISE=off`.
- Start original capture immediately; remove the DeepFilterNet wait from the Record path.
- Stop treating a sidecar failure as analysis-ineligible.
- Upload the original unconditionally; upload the sidecar only when ready.
- Update History copy and local status.

Gate: on a mid-range phone, repeated long recordings upload and analyse without `denoiser_overloaded` blocking anything.

### Phase 5 — Manager

- Add `preparing`/`denoising` labels.
- Replace the `hasUploadedAnalysisAudio` terminal gate with state/error-code-driven copy.
- Add audio-preparation retry and artifact-source labels.
- Update filters/counts.

Gate: operators can distinguish “preparing”, “transcribing”, “failed”, and “ready”; denoised playback is available exactly when the artifact is ready.

### Phase 6 — Hardening

- Add queue-age and stage telemetry.
- Add a feature flag to re-enable the optional device sidecar after server denoising is proven.
- Add S3/presigned handoff only if the inline transport approaches its size guard.
- Re-run the device matrix and update `docs/implementation-plan.md` with the outcome.

---

## 14. Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Modal cold start or outage | Analysis delayed | Retry with backoff; manager shows “preparing — retrying”; original remains playable |
| Inline response size limit | Artifact truncated | 64 kbps Opus + 8 MB guard; fall back to S3/presigned handoff if exceeded |
| Opus re-encoding quality | Slightly lower ASR accuracy | Use 64 kbps mono for output, 96 kbps for input; evaluate WER on representative multilingual fixtures; FLAC/S3 path is the escape hatch |
| Double denoising | Wasted GPU spend | Device artifact check first; re-check before server store; artifact CAS |
| Device/server race | Wrong artifact bound | Immutable `objectKey` + `sha256` binding; pre-store re-read; server artifact precedence |
| New `AnalysisState` values | Broken filters/counts | Update schema, manager maps, and tests in the same change; TypeScript exhaustive maps |
| Backfill cost spike | Unexpected Modal bill | Throttled backfill script; batch limits; monitor stage metrics |
| Local development without Modal | No server denoise | `SERVER_DENOISE_ENABLED=false` + device sidecar; document the limitation |
| Privacy boundary confusion | Original reaches the denoiser | Document that only Modal DeepFilterNet receives the original; Pyannote receives only the denoised artifact; never log audio bytes |
| Ten-minute cap | Long recordings fail | PWA caps at 590 s; API hard cap at 600 s; no silent truncation; clear manager copy |
| `createApp` positional fragility | Mis-wiring | Options-object refactor lands first |

---

## 15. Decisions to freeze before implementation

1. **Server artifact encoding.** Default: 48 kHz mono Opus at 64 kbps in OGG. Alternative: FLAC over an S3/presigned handoff if ASR quality requires lossless. Do not ship raw 57.6 MB WAV through the Modal proxy.
2. **Device sidecar default.** Off in production for the first release; keep `optional` behind a flag. The server path is the reliability contract.
3. **Modal GPU.** Start with `L4`/`A10` and `max_containers=2`; measure. If CPU inference is fast enough, a CPU-only deployment reduces cost; do not decide from intuition.
4. **State model.** Extend `AnalysisState` with `preparing`/`denoising` rather than hiding stages behind `transcribing`. The manager needs truthful progress.
5. **Retry ownership.** The transcription job owns denoise retries. No separate denoise job collection, no second drain loop.
6. **Device error semantics.** Device denoise failures are diagnostics, never terminal analysis outcomes. The only terminal analysis outcomes are missing/undecodable/oversized originals and exhausted server retries.

---

## 16. Definition of done

- A phone can record with the device denoiser disabled and still reach transcript + conversation analysis.
- A phone with the device denoiser enabled but overloaded still reaches transcript + conversation analysis via the server.
- `denoiser_overloaded` no longer prevents analysis; it is recorded as device telemetry.
- The API never sends the original to Pyannote. The bound Pyannote input is always a complete, duration-validated 48 kHz analysis artifact with a recorded `objectKey` and `sha256`.
- Transient Modal failures retry automatically; permanent failures are clearly labelled and do not loop.
- Manager shows `preparing`, `denoising`, `transcribing`, `analyzing`, `ready`, and terminal error states truthfully, with the correct retry action.
- Legacy `denoiser_overloaded` recordings can be backfilled and analysed.
- Automated tests and the device verification matrix pass.
- Deployment documentation and required environment variables are updated.

---

## 17. File-by-file change map

| File | Change |
| --- | --- |
| `packages/domain/src/index.ts` | Add `AnalysisState` stages, `DenoisingState` stages, `DenoiseSource`, new artifact fields, pending helper |
| `packages/contracts/src/index.ts` | Mirror artifact fields; add retry input/response types |
| `packages/api-client/src/index.ts` | Add `retryRecordingAnalysisAudio`; keep device input fields scoped |
| `apps/api/src/app.ts` | Options-object `createApp`; schedule on `/audio/complete`; remove artifact gate on transcript GET/retry/reprocess; add `/analysis-audio/retry`; update analysis state schema; update `conversationAnalysisFor` |
| `apps/api/src/index.ts` | Read denoise config; construct client; pass worker; drain uploaded recordings without jobs; startup validation |
| `apps/api/src/services/denoise.ts` | `DenoiseProvider`, `DenoiseResult`, `DenoiseError`, config reader |
| `apps/api/src/services/modal-denoise.ts` | Modal submit/poll/download client with resume |
| `apps/api/src/services/denoise-audio.ts` | ffmpeg prepare/decode/validate/hash |
| `apps/api/src/services/openai-transcription-worker.ts` | `preparing`/`denoising` stages; retry/backoff; artifact precedence; server completion |
| `apps/api/src/repositories/mongo-transcription-repository.ts` | Stage fields; optional artifact binding; `scheduleRetry`; `nextAttemptAt` claim |
| `apps/api/src/repositories/mongo-recording-repository.ts` | `completeServerDenoisedAnalysisAudio`; device-overwrite guard; `findRecordingsWithoutPipelineJob`; state graph; indexes |
| `apps/api/src/repositories/demo-repository.ts` | Interface parity for new methods |
| `apps/api/denoise/modal_app.py` | Authenticated Modal app, job protocol, volume-cached model |
| `apps/api/denoise/denoise.py` | Decode, DeepFilterNet3 enhance, Opus encode, metadata |
| `apps/api/denoise/requirements.txt` | Pinned Modal/DFN/Torch stack |
| `apps/field-pwa/src/main.tsx` | Original-first capture; optional sidecar; neutral failure copy; no DFN wait |
| `apps/field-pwa/src/sync/metadata-registration.ts` | Omit failed artifact / send `not_started`; separate device diagnostics |
| `apps/field-pwa/src/sync/audio-upload.ts` | Always upload original; sidecar only when ready; no blocking analysis state |
| `apps/field-pwa/src/storage/*` | Optional local `serverAnalysisState`; History copy |
| `apps/manager/src/main.tsx` | New state labels; artifact source; retry routing; filter/count updates |
| `apps/manager/src/conversation-analysis.tsx` | Pending vs terminal copy; denoised playback gating |
| `compose.yml`, `.env.production.example`, `deploy.sh` | Require/propagate `MODAL_DENOISE_*` and server denoise settings |
| `docs/openai-transcription-setup.md` or `docs/server-denoising-setup.md` | Modal deploy and environment instructions |
| `docs/implementation-plan.md` | Record the implemented outcome after rollout |
