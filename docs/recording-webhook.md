# Record a visit from the geofencing app

The geofencing project detects entry and exit. Its backend can send both events to the Field Source PWA through one webhook. Open the installed PWA at its usual address. It listens automatically in the foreground, and Field Source creates an internal visit ID for each recording.

## Configure and try it locally

Set `RECORDING_WEBHOOK_TOKEN` in the API environment to a random secret. The API and the geofencing backend share this secret. Keep it in server configuration. The browser uses a separate, short-lived credential.

For a local smoke test with no database or transcription credentials, run this from the workspace root in one terminal. The default app uses the demo repository. Audio created during the smoke test is a new capture from the browser microphone.

```sh
RECORDING_WEBHOOK_TOKEN=local-test-token STORAGE_DRIVER=local bun --no-env-file -e 'const { createApp } = await import("./apps/api/src/app"); createApp().listen({ port: 3004, hostname: "127.0.0.1" });'
```

In another terminal, run `bun run dev:field` and open `http://localhost:5173/`. Keep the PWA in the foreground. To grant microphone permission ahead of time, use **Show available microphones**. After everyone agrees to be recorded, send `start` from a third terminal.

```sh
BASE=http://localhost:5173/api
TOKEN=local-test-token

# Enter the geofence. Wait for the PWA timer to start.
curl --fail-with-body "$BASE/v1/recording-control/webhook" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"action":"start"}'

# Exit the geofence. The PWA stops and saves the recording to History.
curl --fail-with-body "$BASE/v1/recording-control/webhook" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"action":"stop"}'
```

When the recorder is ready again, use the same commands for the next visit from the same PWA.

## Connect the geofencing project

POST `{"action":"start"}` on entry after everyone has agreed to be recorded. The authenticated start confirms that the caller already obtained consent, and Field Source records when that confirmation arrived. POST `{"action":"stop"}` on exit. Use `https://<pwa-host>/api/v1/recording-control/webhook` through the PWA proxy, or `/v1/recording-control/webhook` on the API host directly. If the other project detects transitions in its frontend, send them through its backend to keep the webhook token server-side.

The webhook targets the sole ready PWA on that API instance. A start returns `409` if multiple PWAs are ready. Once a recording starts, stop targets that recording.

| HTTP response | Meaning |
| --- | --- |
| `202` | The API accepted the command. This acknowledges delivery to the API. The PWA shows whether the microphone started and whether the recording saved. |
| `401` | The webhook bearer token is missing or incorrect. |
| `404` | No PWA is ready for a new recording. |
| `409` | More than one PWA is ready, or the previous recording is still stopping. |
| `422` | The action is invalid, or an older caller explicitly denied consent. |
| `503` | The webhook token is unset on the API. |

The PWA checks for commands about once a second while connected. An idle connection expires after 15 seconds without a check. The PWA can start within 15 seconds of the first accepted start, so a delayed reconnect cannot start an old visit. Repeating a start leaves that window unchanged. Repeating a stop leaves the session stopped. The PWA must be open in the foreground to start, with microphone permission on HTTPS or localhost. Keep it open and connected for prompt remote stop delivery. If the phone loses connectivity during recording, the salesperson can stop it locally.

Session state is held in the API process. Use a single API instance for this integration. After a restart, a waiting PWA reconnects automatically. The same PWA can receive a fresh start after it reconnects and the recorder is ready. Completed recordings follow the regular local storage and sync flow.
