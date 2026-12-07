import { expect, test } from 'bun:test';
import { createApp } from './app';

test('webhook runs multiple recording cycles on one receiver with internal visit IDs', async () => {
  const app = createApp({ recordingWebhookToken: 'synthetic-webhook-token' });
  const root = '/v1/recording-control';
  const webhookAuth = 'Bearer synthetic-webhook-token';
  const post = (path: string, body: object, authorization?: string) => app.handle(root + path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authorization ? { authorization } : {})
    },
    body: JSON.stringify(body)
  });
  const send = (action: string, authorization = webhookAuth) =>
    post('/webhook', { action }, authorization);
  const poll = (token: string, ready = true) => app.handle(root + '/receiver', {
    headers: { authorization: 'Bearer ' + token, 'x-recording-ready': String(ready) }
  });
  const finish = (token: string, visitId: string) => app.handle(root + '/receiver/recordings/' + visitId, {
    method: 'DELETE',
    headers: { authorization: 'Bearer ' + token }
  });
  const receiverToken = crypto.randomUUID();
  const otherToken = crypto.randomUUID();

  expect((await send('start')).status).toBe(404);
  expect((await post('/receiver', { receiverToken })).status).toBe(201);
  expect((await post('/receiver', { receiverToken })).status).toBe(200);
  expect((await poll(otherToken)).status).toBe(404);
  expect((await (await poll(receiverToken)).json()).state).toBe('ready');
  expect((await send('start', 'Bearer wrong-token')).status).toBe(401);
  const consentRequired = await post('/webhook', { action: 'start', consentConfirmed: false }, webhookAuth);
  expect(consentRequired.status).toBe(422);
  expect((await consentRequired.json()).code).toBe('recording_consent_required');

  expect((await post('/receiver', { receiverToken: otherToken })).status).toBe(201);
  expect((await (await poll(otherToken)).json()).state).toBe('ready');
  const ambiguous = await send('start');
  expect(ambiguous.status).toBe(409);
  expect((await ambiguous.json()).code).toBe('recording_receiver_ambiguous');
  await poll(otherToken, false);

  const started = await send('start');
  expect(started.status).toBe(202);
  expect(await started.json()).toEqual({ action: 'start' });
  const first = await (await poll(receiverToken, false)).json();
  expect(first.state).toBe('start');
  expect(Number.isFinite(Date.parse(first.consentRecordedAt))).toBe(true);
  expect((await send('start')).status).toBe(202);
  expect((await (await poll(receiverToken, false)).json()).visitId).toBe(first.visitId);
  expect((await (await poll(otherToken, false)).json()).state).toBe('ready');

  expect((await send('stop')).status).toBe(202);
  expect((await send('stop')).status).toBe(202);
  expect((await send('start')).status).toBe(409);
  expect((await (await poll(receiverToken, false)).json()).state).toBe('stop');
  expect((await finish(receiverToken, first.visitId)).status).toBe(200);

  expect((await (await poll(receiverToken)).json()).state).toBe('ready');
  expect((await send('start')).status).toBe(202);
  const second = await (await poll(receiverToken, false)).json();
  expect(second.state).toBe('start');
  expect(second.visitId).not.toBe(first.visitId);
  expect((await finish(receiverToken, first.visitId)).status).toBe(200);
  expect((await (await poll(receiverToken, false)).json()).visitId).toBe(second.visitId);
});
