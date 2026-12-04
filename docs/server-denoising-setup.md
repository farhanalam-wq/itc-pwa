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

Run `download_model` before the first deploy (and after changing the pinned DeepFilterNet version). It builds the GPU image, downloads the model weights into the `itc-denoise-staging-models` Volume, and commits them; the serving containers mount that volume read-only. The app uses an L4/A10 GPU with at most two containers, a 60-second scale-down window, and a 600-second timeout.

Create a Modal proxy-auth token and use its key and secret as `MODAL_DENOISE_KEY` and `MODAL_DENOISE_SECRET`. The API sends them as `Modal-Key` and `Modal-Secret` headers, matching the existing Pyannote integration.

## Configure the API

Set these values in `.env.production` (or the API environment):

```bash
SERVER_DENOISE_ENABLED=true
MODAL_DENOISE_URL=https://<workspace>--itc-denoise-staging.modal.run
MODAL_DENOISE_KEY=<modal proxy-auth key>
MODAL_DENOISE_SECRET=<modal proxy-auth secret>
SERVER_DENOISE_MAX_ATTEMPTS=5
SERVER_DENOISE_MAX_INPUT_BYTES=27262976
```

`MODAL_DENOISE_URL` must be an HTTPS `*.modal.run` origin with no path, query, or credentials. The API logs whether server denoising is enabled at startup. If the variables are absent, the API still accepts originals and device artifacts. A recording that needs a server artifact fails with `server_denoise_not_configured` rather than being silently sent to Pyannote; the manager shows an audio-preparation failure, and the backfill below resets those recordings once a provider is configured.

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
