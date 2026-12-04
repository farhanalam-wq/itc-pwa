# Multi-transcriber implementation plan

**Status** · Flagged implementation available, staging pilot pending, 2026-12-04

Add **Compare transcriptions** to the Manager’s recording review. An administrator can run the current OpenAI file transcriber, OpenAI Realtime transcription, and Gemini Live transcription on a single finalized recording. One audio player and a shared speaker timeline let reviewers hear the source while comparing the three results. Start with selected recordings so the team can measure accuracy, latency, and cost before deciding whether to run comparisons automatically.

The first release uses server-side replay of stored audio. Field capture and offline upload stay on their current path. The existing transcript continues to feed sales analysis, including its evidence links and confirmed-order rules. Comparison results are available for review as soon as each provider finishes.

### Current implementation

`TRANSCRIPTION_COMPARISONS_ENABLED=1` enables the on-demand worker and start action. `GEMINI_API_KEY` adds Gemini Live to the available models. The implementation uses one renewable MongoDB lease per comparison, with the provider runs and bounded clip results in the same document. It runs providers serially and opens an isolated streaming session per clip. Managers can retry a failed provider manually, and the worker resumes after a process interruption from saved clip results. Per-provider scheduling, automatic backoff, and streaming-session reuse are follow-up work if pilot latency or rate limits warrant them.

The OpenAI File and Realtime runs returned matching text for one synthetic phrase using the same worker and an isolated MongoDB. Gemini setup, final-event handling, and cancellation passed local tests. Live Gemini, deployment-image validation, and accuracy measurements on reviewable field recordings remain pending. [Smoke commands and pilot scoring](../apps/api/evaluation/README.md#multi-transcriber-pilot)

## Providers and SDKs

| Run | SDK and endpoint | Adapter behavior |
| --- | --- | --- |
| OpenAI File · `gpt-transcribe` | Reuse `openai@7.60.0` from `bun.lock` and the existing `audio.transcriptions.create` adapter. | Submit the existing PCM16 WAV clips, preserving the baseline configuration. Capture detected language codes when supplied. |
| OpenAI Realtime · `gpt-live-transcribe` | Reuse `OpenAIRealtimeWebSocket` from the installed `openai/realtime/websocket` export. Its connection type accepts `intent: 'transcription'`. | Open a server-side transcription session, configure mono 24 kHz PCM16, append frames, and explicitly commit each input turn. Associate final events with the committed item ID. The shared Pyannote timeline supplies speaker labels and times. |
| Gemini Live · `gemini-3.5-transcribe-live` | Use `@google/genai@3.7.0` with `ai.live.connect` on the Gemini Developer API for the smoke test. | Configure text output and verbatim input transcription. Wait for setup completion, then send mono 16 kHz PCM16 via `sendRealtimeInput`. Persist final input transcription events. Confirm client-controlled end-of-turn behavior in verbatim mode before reusing sessions across clips. |

Use the current `OPENAI_API_KEY` and a server-side `GEMINI_API_KEY` for the Developer API smoke test. Google lists a 10-minute limit for Live transcription and experimental Bengali support for India and Bangladesh in its Cloud model documentation. Include both cases in the pilot. Keep `gemini-3.5-transcribe` as an optional later file-based comparison if the team wants to measure Google’s file and streaming modes independently. [OpenAI Realtime](https://developers.openai.com/api/docs/guides/realtime-transcription) · [Gemini Developer API model availability](https://ai.google.dev/gemini-api/docs/pricing/#gemini-3.5-transcribe-live) · [Gemini models and language support](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/3-5-transcribe) · [Google JavaScript SDK](https://github.com/googleapis/js-genai)

From `apps/api`, run `bun run prototype:transcribe-live openai` or `bun run prototype:transcribe-live gemini` with the corresponding key in the API environment. The command generates the same synthetic English phrase using FFmpeg’s `flite` filter and sends only that fixture. Run the spike in the deployment image before shipping. Check authentication and model entitlement, setup and final event shape, flush behavior, short clips near the current 100 ms cutoff, consecutive clips, disconnects, and the longest supported recording. Verify how quickly each service accepts replay and set pacing and backpressure from the results. Keep any transport fallback local to the affected adapter. Provider WebSockets originate in the API process, so the Manager can use its existing HTTP polling pattern.

## Shared audio and comparable results

1. **Bind the comparison to one analysis artifact.** Require a finalized, uploaded recording and a ready denoised artifact. Store its object key, storage driver, SHA-256 and duration in the comparison. Verify the bytes before sending them to providers. A replaced or missing artifact makes unfinished work stale. Provide a fresh comparison for the new artifact.
2. **Persist a versioned clip manifest.** Extract the decode, Pyannote, and clip-planning steps from [`diarized-transcription.ts`](../apps/api/src/services/diarized-transcription.ts). Preserve the existing mono decode and clip-boundary behavior. Store the decoded-audio hash, Pyannote model and revision, clipping version, and ordered clip IDs, start and end times, estimated speaker, and overlap flag. Save boundaries before recognition, including clips that later yield blank text. The current job clears its diarization checkpoint on completion and omits blank turns from the published transcript. Prepare a manifest once for older recordings that lack one. [Current completion write](../apps/api/src/repositories/mongo-transcription-repository.ts#L315)
3. **Replay the same time intervals.** Generate each provider’s required representation from the shared audio. Preserve the source time offsets across sample rates. Stream with bounded buffers and a defined finalization deadline. Validate isolated clips first, then test session reuse to avoid opening hundreds of sockets for one recording. Reuse a provider session only after verifying that each final can be mapped to exactly one clip and that the session’s context policy is recorded. Report unsupported clips explicitly and include short and overlapping speech in coverage reporting.
4. **Establish a valid baseline.** Reuse a stored OpenAI baseline only if its artifact, exact clip manifest, model, and configuration match. Otherwise run the current file adapter on the shared manifest. Avoid comparing fresh results against a legacy transcript whose empty clips and boundaries cannot be reconstructed. Record per-run language hints, domain vocabulary, streaming delay, endpointing, and context policy. Use the same domain hints where supported, and record provider-specific differences.

## Backend and data model

Keep the canonical `transcription_jobs` collection and `/transcript` contract in place. Add a comparison repository and worker. Keep provider event handling in adapters under `apps/api/src/services`, with the worker owning artifact validation, timeouts, persistence, and retry policy. Use the shared turn shape where possible and add explicit comparison contracts in `packages/domain` and `packages/contracts`. Add matching calls in `packages/api-client`.

| Record | Contents and identity |
| --- | --- |
| Comparison | Recording ID, artifact binding, manifest and digest, requested provider configurations, requester, and timestamps. Use a unique request fingerprint over recording ID, artifact hash, manifest/preprocessing version, and sorted provider configurations so repeated starts converge. Persist the parent before creating provider jobs. Idempotent reconciliation creates any missing child jobs after a restart. |
| Provider run | Unique `(comparisonId, providerKey, configHash)`. Store model and mode, `queued` / `processing` / `completed` / `partial` / `failed` / `stale` state, attempt and lease token, retry time, clip counts, elapsed time, and available usage. Record a sanitized failure code and whether it can be retried. |
| Clip result | Store a bounded map of results keyed by clip ID in the provider run document. Each result includes final verbatim text, available language codes and provider timings, and an outcome of text, no speech returned, failed, or unsupported. Preserve the manifest’s time bounds as the playback reference. A missing final event is an unfinished or failed clip. A provider that returns no text for every clip gets an explicit no-text outcome in the summary. |

Use atomic MongoDB claims and renewable leases per provider run. Check the claim token before network work and include it in every result update, so a stale worker cannot write into a newer attempt. Enforce the existing 500-clip limit and cap persisted output to stay within MongoDB document limits. Oversized output is an explicit incomplete result. On interruption, replay only clips without saved finals and deduplicate writes. A request that reaches a provider immediately before a disconnect can be billed again on replay. Apply bounded backoff for rate limits, timeouts, and transient transport errors. Surface credentials, unsupported input, and exhausted retries separately. Cap comparison concurrency per provider so replay cannot starve the existing production queue. Start with one concurrent recording per streaming provider in staging and tune from measurements.

Proposed routes under `/v1/recordings/:recordingId/transcript-comparisons`:

- `POST /` validates eligibility and enabled providers and returns `202` with the comparison ID and current state. Repeated identical requests return the existing comparison.
- `GET /` lists comparisons and provider availability for this recording. `GET /:comparisonId` returns the manifest, provider progress, and final clip results. Poll while the panel is open and work is active.
- `POST /:comparisonId/runs/:runId/retry` requeues unfinished work for one retryable provider run. App and repository checks verify that both IDs belong to the recording.

Reuse the existing admin session checks and Manager-origin validation on writes. Validate parameters, bodies, and response projections with the existing Elysia `t` pattern. The route handlers schedule work, while the worker owns outbound sockets. Keep Elysia pinned at `2.0.0-rc.3` and check new schemas against that installed version. [Existing transcript routes](../apps/api/src/app.ts#L1148) · [Elysia 2 validation reference](https://next.elysiajs.com/essential/validation.md)

Integrate with recording deletion. Block new claims and cancel in-flight comparison jobs before removing results and the recording’s artifacts. Test a delayed provider response after deletion and a second deletion after partial cleanup. Keep provider destinations and credentials server-side. Before enabling real recordings for a new destination, confirm that the organization’s recording consent, provider terms, and retention settings cover that destination. Log job IDs, timing, usage, and failure codes. Keep audio, transcript text, and raw provider payloads out of operational logs. [Product principles](../PRODUCT.md)

## Manager review

- Place **Compare transcriptions** in the existing uploaded recording review. Show providers available for the recording, their model and mode, progress in completed clips, elapsed time, and a retry action where relevant. Give unavailable providers and stale audio a short reason.
- On desktop, show one row per shared clip with speaker, time, and a column for each run. The time seeks the shared audio player. On narrow screens, use a model selector on the same timeline. Preserve keyboard access, mixed-script text direction, and an accessible name for each seek control. Include clear states for no speech returned, an incomplete run, and missing clips.
- Label the existing analysis input **Production transcript**. Store any reviewer-approved reference text separately from provider outputs and preserve reviewer and revision metadata. Existing demo fixtures retain their synthetic label throughout review. [Existing player and transcript views](../apps/manager/src/main.tsx#L1012) · [Design direction](../DESIGN.md)

## Evaluation and rollout

Start with a small, human-verified set of consented shop recordings. Include quiet and noisy audio, overlapping speech, short retailer responses, and English–Hindi–Bangla code-switching. Keep synthetic samples for smoke and regression tests. For evaluation, hide model names during listening review where possible and use an adjudicated reference transcript tied to audio intervals.

| Measure | How to read it |
| --- | --- |
| Recognition accuracy | Report word and character error rates using a documented, versioned normalizer that preserves language and script and handles punctuation consistently. Slice by language, code-switching, and noise. Keep the original output visible alongside the score. |
| Business-critical accuracy | Check product and brand names, pack sizes, quantities, prices, dates, negation, and who explicitly agreed to an order. Track omitted and invented commitments separately. |
| Coverage and reliability | Report comparable-clip accuracy alongside overall speech coverage, blank responses, unsupported clips, truncation, failed runs, and retries. Include incomplete or missing results in the reliability denominator. The model score does not measure Pyannote’s speaker attribution because the runs share one timeline. |
| Latency and cost | Report queue time, provider processing time, and time to final transcript separately. Summarize p50/p95 when sample size permits and report cost per audio minute with replay or retry usage included when available. The replay test measures time to usable results from a stored recording. |

Agree on acceptable coverage, business-critical error, processing-time, and cost thresholds before selecting a production model. If the team later promotes a model, record the canonical transcript run ID and artifact binding, and explicitly rerun downstream analysis against that version so reports retain traceable evidence. Benchmark microphone streaming separately if live captions become a product requirement.

## Implementation sequence

| Phase | Work | Acceptance |
| --- | --- | --- |
| 0 · Provider spikes | Prove OpenAI and Google transcription from the production Bun container using the same short synthetic WAV. Check replay pacing, finalization, retries, credential setup, and sample-rate conversion. | Both adapters produce final text and handle an interrupted stream. The spike records the chosen clip/session boundary strategy and normalizes final events to a clip ID. |
| 1 · Backend vertical slice | Persist the shared manifest, implement job and clip storage, wire the baseline plus one Live adapter through the comparison routes. | One recording produces two independently persisted results. Duplicate requests, worker restart, artifact replacement, and late results after deletion behave predictably. Existing production transcription and analysis still pass regression tests. |
| 2 · Three-way Manager review | Add the other Live adapter and build the comparison panel on the existing player. | A Manager can launch a run, open it after reload, compare all three results, seek to a disagreement, and retry a failed provider without restarting successful runs. Synthetic and recorded sources remain distinguishable. |
| 3 · Staging pilot | Measure the representative set and tune pacing, bounds, and retry behavior. Keep an API-side enable flag for the comparison worker and UI. | Publish the quality, coverage, timing and cost results by provider. Decide whether to expand the pilot, enable automatic comparisons, or keep comparisons on demand. Turning the feature off stops new comparison dispatch and preserves access to completed results. |

Add focused Bun tests for provider event correlation, last-clip finalization, resampling boundaries, duplicate starts, concurrent claims, retries, and stale writes. Exercise Elysia routes for authorization and recording ownership, and verify the Manager’s complete, partial, empty, and failed states at desktop and phone widths. Run workspace typecheck and build, then repeat the synthetic end-to-end test with live providers before the pilot.
