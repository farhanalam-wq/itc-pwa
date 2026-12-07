import { createHash, timingSafeEqual } from 'node:crypto';
import { Elysia, t } from 'elysia';

const RECEIVER_LEASE_MS = 15_000;
const START_WINDOW_MS = 15_000;
const RECORDING_LEASE_MS = 15 * 60_000;
const MAX_RECEIVERS = 2_000;
const receiverPath = '/v1/recording-control/receiver';
const unavailable = { code: 'recording_control_disabled', message: 'Remote recording is disabled.' };
const noReceiver = { code: 'recording_receiver_unavailable', message: 'Open the field PWA and keep it in the foreground.' };

interface RemoteRecording {
  visitId: string;
  consentRecordedAt: string;
  startBy: number;
  expiresAt: number;
  stopping: boolean;
}

interface Receiver {
  availableUntil: number;
  expiresAt: number;
  recording?: RemoteRecording;
}

const tokenDigest = (token: string) => createHash('sha256').update(token).digest();
function receiverKey(request: Request) {
  const authorization = request.headers.get('authorization');
  return authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined;
}

export function recordingControlRoutes(webhookToken?: string) {
  const receivers = new Map<string, Receiver>();
  const webhookDigest = webhookToken ? tokenDigest('Bearer ' + webhookToken) : undefined;

  function findReceiver(key: string, now: number) {
    const receiver = receivers.get(key);
    if (receiver?.recording && receiver.recording.expiresAt <= now) receiver.recording = undefined;
    if (!receiver || receiver.recording || receiver.expiresAt > now) return receiver;
    receivers.delete(key);
  }

  return new Elysia({ name: 'recording-control' })
    .post(receiverPath, {
      body: t.Object({ receiverToken: t.String({ format: 'uuid' }) })
    }, ({ body: { receiverToken }, set, status }) => {
      set.headers['cache-control'] = 'no-store';
      if (!webhookDigest) return status(503, unavailable);
      const now = Date.now();
      for (const key of receivers.keys()) findReceiver(key, now);
      if (receivers.has(receiverToken)) return { ok: true };
      if (receivers.size >= MAX_RECEIVERS) {
        return status(503, { code: 'recording_control_busy', message: 'Remote recording is busy. Try again later.' });
      }
      receivers.set(receiverToken, { availableUntil: 0, expiresAt: now + RECEIVER_LEASE_MS });
      return status(201, { ok: true });
    })
    .get(receiverPath, ({ request, set, status }) => {
      set.headers['cache-control'] = 'no-store';
      const key = receiverKey(request);
      const now = Date.now();
      const receiver = key ? findReceiver(key, now) : undefined;
      if (!receiver) return status(404, noReceiver);
      receiver.expiresAt = now + RECEIVER_LEASE_MS;
      receiver.availableUntil = request.headers.get('x-recording-ready') === 'true' ? receiver.expiresAt : 0;
      const recording = receiver.recording;
      if (!recording) return { state: 'ready' as const };
      return {
        state: recording.stopping ? 'stop' as const : 'start' as const,
        visitId: recording.visitId,
        startRemainingMs: Math.max(0, recording.startBy - now),
        consentRecordedAt: recording.consentRecordedAt
      };
    })
    .delete(receiverPath + '/recordings/:visitId', {
      params: t.Object({ visitId: t.String({ format: 'uuid' }) })
    }, ({ params: { visitId }, request, status }) => {
      const key = receiverKey(request);
      const receiver = key ? findReceiver(key, Date.now()) : undefined;
      if (!receiver) return status(404, noReceiver);
      if (receiver.recording?.visitId === visitId) receiver.recording = undefined;
      return { ok: true };
    })
    .post('/v1/recording-control/webhook', {
      body: t.Object({
        action: t.Union([t.Literal('start'), t.Literal('stop')]),
        consentConfirmed: t.Optional(t.Boolean())
      }, { additionalProperties: false })
    }, ({ body: { action, consentConfirmed }, request, status }) => {
      if (!webhookDigest) return status(503, unavailable);
      if (!timingSafeEqual(webhookDigest, tokenDigest(request.headers.get('authorization') ?? ''))) {
        return status(401, { code: 'recording_control_unauthorized', message: 'A valid webhook bearer token is required.' });
      }
      if (action === 'start' && consentConfirmed === false) {
        return status(422, { code: 'recording_consent_required', message: 'Confirm everyone agreed to be recorded before sending start.' });
      }

      const now = Date.now();
      const available: Receiver[] = [];
      let active: RemoteRecording | undefined;
      for (const key of receivers.keys()) {
        const receiver = findReceiver(key, now);
        if (!receiver) continue;
        if (receiver.recording) active = receiver.recording;
        else if (receiver.availableUntil > now) available.push(receiver);
      }

      if (action === 'stop') {
        if (active) active.stopping = true;
        return status(202, { action });
      }
      if (active) {
        if (active.stopping) {
          return status(409, { code: 'recording_in_progress', message: 'Wait for the current recording to finish.' });
        }
        return status(202, { action });
      }
      if (available.length === 0) return status(404, noReceiver);
      if (available.length > 1) {
        return status(409, { code: 'recording_receiver_ambiguous', message: 'More than one field PWA is ready. Keep only the intended PWA in the foreground.' });
      }
      available[0].recording = {
        visitId: crypto.randomUUID(),
        // The authenticated start is the caller's confirmation of consent.
        consentRecordedAt: new Date(now).toISOString(),
        startBy: now + START_WINDOW_MS,
        expiresAt: now + RECORDING_LEASE_MS,
        stopping: false
      };
      return status(202, { action });
    });
}
