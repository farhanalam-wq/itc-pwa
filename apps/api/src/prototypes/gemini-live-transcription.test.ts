import { expect, test } from 'bun:test';
import { LiveServerMessage, type LiveCallbacks, type LiveSendRealtimeInputParameters } from '@google/genai';
import { transcribeGeminiLive } from './gemini-live-transcription';

test('waits for setup and takes only the finalized input transcript after ending the activity', async () => {
  const sent: LiveSendRealtimeInputParameters[] = [];
  let callbacks!: LiveCallbacks;
  let closed = false;
  const result = transcribeGeminiLive(new Uint8Array(3200), AbortSignal.timeout(1000), async (params) => {
    callbacks = params.callbacks;
    return {
      close: () => { closed = true; },
      sendRealtimeInput: (message) => {
        sent.push(message);
        if (message.activityEnd) {
          callbacks.onmessage(Object.assign(new LiveServerMessage(), {
            serverContent: { interimInputTranscription: { text: 'Partial' } }
          }));
          callbacks.onmessage(Object.assign(new LiveServerMessage(), {
            serverContent: { inputTranscription: { text: 'Synthetic speech', finished: true } }
          }));
        }
      }
    };
  });
  expect(sent).toEqual([]);
  callbacks.onmessage(Object.assign(new LiveServerMessage(), { setupComplete: {} }));
  expect(await result).toBe('Synthetic speech');
  expect(sent.map((message) => Object.keys(message)[0])).toEqual(['activityStart', 'audio', 'activityEnd']);
  expect(sent[1]?.audio?.mimeType).toBe('audio/pcm;rate=16000');
  expect(closed).toBe(true);
});

test('closes a session that finishes connecting after cancellation', async () => {
  const abort = new AbortController();
  const connection = Promise.withResolvers<{ close: () => void; sendRealtimeInput: () => void }>();
  let closed = false;
  const result = transcribeGeminiLive(new Uint8Array(3200), abort.signal, () => connection.promise);
  abort.abort();
  await expect(result).rejects.toThrow('cancelled');
  connection.resolve({ close: () => { closed = true; }, sendRealtimeInput: () => { throw new Error('unexpected replay'); } });
  await connection.promise;
  expect(closed).toBe(true);
});
