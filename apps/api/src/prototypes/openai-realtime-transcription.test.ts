import { expect, test } from 'bun:test';
import type { RealtimeClientEvent } from 'openai/resources/realtime/realtime';
import { transcribeOpenAIRealtime } from './openai-realtime-transcription';

function fakeConnection(onSend: (event: RealtimeClientEvent) => void) {
  const socket = new EventTarget();
  const listeners = new Map<string, (event: unknown) => void>();
  let closed = false;
  const connection = {
    socket,
    on: (name: string, listener: (event: unknown) => void) => listeners.set(name, listener),
    send: onSend,
    close: () => { closed = true; }
  } as unknown as ReturnType<NonNullable<Parameters<typeof transcribeOpenAIRealtime>[2]>>;
  return {
    connect: () => connection,
    emit: (event: unknown) => listeners.get('event')?.(event),
    open: () => socket.dispatchEvent(new Event('open')),
    disconnect: () => socket.dispatchEvent(new Event('close')),
    isClosed: () => closed
  };
}

test('matches the committed item even if its final arrives before the acknowledgment', async () => {
  const sent: string[] = [];
  const fake = fakeConnection((event) => {
    sent.push(event.type);
    if (event.type === 'session.update') fake.emit({ type: 'session.updated' });
    if (event.type === 'input_audio_buffer.commit') {
      fake.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'other', transcript: 'Other' });
      fake.emit({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'clip', transcript: 'Synthetic speech' });
      fake.emit({ type: 'input_audio_buffer.committed', item_id: 'clip' });
    }
  });
  const result = transcribeOpenAIRealtime(new Uint8Array(4800), AbortSignal.timeout(1000), fake.connect);
  fake.open();
  expect(await result).toBe('Synthetic speech');
  expect(sent).toEqual(['session.update', 'input_audio_buffer.append', 'input_audio_buffer.commit']);
  expect(fake.isClosed()).toBe(true);
});

test('reports a disconnected stream without returning partial text', async () => {
  const fake = fakeConnection(() => {});
  const result = transcribeOpenAIRealtime(new Uint8Array(4800), AbortSignal.timeout(1000), fake.connect);
  fake.emit({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'clip', delta: 'Partial' });
  fake.disconnect();
  await expect(result).rejects.toThrow('closed before sending a final transcript');
  expect(fake.isClosed()).toBe(true);
});
