# Server denoising setup

Server-authoritative denoising makes the API responsible for the 48 kHz analysis copy that is sent to Pyannote and the transcription provider. The phone-side DeepFilterNet sidecar is optional and disabled by default. The original recording remains the durable, playable source and is never sent to Pyannote.

## Privacy and storage boundary

- The original capture stays in object storage under the recording's `objectKey`.
- The API decodes the original, downmixes it to 48 kHz mono, and encodes a compact Opus input before calling Modal DeepFilterNet.
- Modal returns a 48 kHz mono Opus artifact. The API verifies its size and SHA-256, stores it under a separate analysis object key, and binds that key and hash to the transcription job.
- Only the complete, validated analysis artifact is sent to Pyannote. The original is never forwarded.
- Once a server artifact is ready, late device uploads do not replace it. A complete device artifact that lands first is kept and server denoising is skipped.

## Deploy the Modal app

The app lives in `apps/api/denoise/` and is intentionally separate from the Pyannote app.

```bash
cd apps/api/denoise
modal run modal_app.py::download_model
modal deploy modal_app.py
```

Run `download_model` before the first deploy and after changing the pinned model. It validates the DeepFilterNet3 weights and commits them to `itc-denoise-staging-models`. The inference containers read those weights from `/model-weights` on a read-only mount. The image uses Python 3.11 for the pinned DeepFilterLib 0.5.6 wheel. The app uses an L4/A10 GPU with at most two containers, a 60-second scale-down window, and a 600-second timeout.

Create a Modal proxy token and use its key and secret as `MODAL_DENOISE_KEY` and `MODAL_DENOISE_SECRET`. For a scoped token, grant it access to the Modal environment where the app was deployed. The API sends `Modal-Key` and `Modal-Secret` headers. Verify that an unauthenticated request returns `401` and that the configured token reaches `GET /jobs/fc-verification-probe` and receives `job_unavailable`. Check the Pyannote credentials separately so transcription can start after denoising. [Modal proxy token documentation](https://modal.com/docs/guide/webhook-proxy-auth)

## Configure the API

Set these values in `.env.production` (or the API environment):

```bash
SERVER_DENOISE_ENABLED=true
MODAL_DENOISE_URL=https://<workspace>--itc-denoise-staging-api.us-east.modal.run
MODAL_DENOISE_KEY=<modal proxy-auth key>
MODAL_DENOISE_SECRET=<modal proxy-auth secret>
SERVER_DENOISE_MAX_ATTEMPTS=5
SERVER_DENOISE_MAX_INPUT_BYTES=27262976
```

Copy `MODAL_DENOISE_URL` from the `api` endpoint in the `modal deploy` output. It must be an HTTPS `*.modal.run` origin with no path, query, or credentials. For local development, use the ignored `apps/api/.env`. The API logs whether server denoising is enabled at startup. With the feature disabled, originals and device artifacts are still accepted. A recording that needs a server artifact fails with `server_denoise_not_configured`. The manager can retry audio preparation after a provider is configured.

Retries use a 30 s, 2 min, 8 min, 30 min backoff, up to `SERVER_DENOISE_MAX_ATTEMPTS`. Permanent input failures (undecodable audio, empty audio, over ten minutes, or an oversized output) stop immediately and surface a terminal manager state.

## Backfill legacy failures

Recordings that failed before this pipeline existed can be reset without re-uploading or modifying the original:

```bash
cd apps/api
bun run backfill:denoise -- --dry-run
bun run backfill:denoise -- --limit 25
bun run backfill:denoise -- --recording-id <recording-id>
```

The script matches either the artifact error code or the queue entry's error code, so legacy jobs that only recorded `denoised_audio_unavailable` are included. It resets matching jobs to `stage: 'preparing'` and clears the terminal error. Permanent input failures (`audio_too_large`, `empty_audio`, `original_audio_unavailable`, `unsupported_audio_format`) are never reset. The script does not call Modal itself; the running API drains the queue on its next cycle. Use `--limit` and the built-in batch pause to keep Modal cost predictable.

## Local development

Without Modal credentials, leave `SERVER_DENOISE_ENABLED` unset or set it to `false`. New recordings queue for audio preparation and then fail with `server_denoise_not_configured` until a provider is configured; the original stays playable. After configuring a provider, reset those recordings with `bun run backfill:denoise`. To exercise the full server path locally, deploy a staging Modal app and point `MODAL_DENOISE_URL` at it.

Device denoising remains available for a fast path by setting `VITE_DEVICE_DENOISE=on` for the Field PWA. Keep it off in production until the handset fleet has been qualified; the server path is the reliability contract.
