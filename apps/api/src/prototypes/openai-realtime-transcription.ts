import OpenAI from 'openai';
import { OpenAIRealtimeWebSocket } from 'openai/realtime/websocket';

export const OPENAI_LIVE_TRANSCRIPTION_MODEL = 'gpt-live-transcribe';
export const OPENAI_LIVE_SAMPLE_RATE = 24_000;

type RealtimeConnection = Pick<OpenAIRealtimeWebSocket, 'on' | 'send' | 'close' | 'socket'>;

export async function transcribeOpenAIRealtime(
  pcm: Uint8Array,
  signal: AbortSignal,
  connect: () => RealtimeConnection = () => new OpenAIRealtimeWebSocket(
    { intent: 'transcription' }, new OpenAI({ apiKey: Bun.env.OPENAI_API_KEY?.trim() })
  ),
  languages = ['en']
): Promise<string> {
  // Realtime commits require at least 100 ms of mono PCM16 audio.
  const frameBytes = OPENAI_LIVE_SAMPLE_RATE * 2 / 10;
  if (pcm.length < frameBytes || pcm.length % 2 !== 0) {
    throw new Error('OpenAI Realtime requires at least 100 ms of complete PCM16 samples.');
  }
  signal.throwIfAborted();
  const connection = connect();
  const stopped = new AbortController();
  const replaySignal = AbortSignal.any([signal, stopped.signal]);
  let abort: () => void = () => {};
  try {
    return await new Promise<string>((resolve, reject) => {
      const finals = new Map<string, string>();
      let committedId: string | undefined;
      let sent = false;
      const checkFinal = () => {
        if (committedId && finals.has(committedId)) resolve(finals.get(committedId)!);
      };
      abort = () => reject(new Error('OpenAI Realtime transcription exceeded its deadline or was cancelled.'));
      signal.addEventListener('abort', abort, { once: true });
      connection.on('error', (error) => {
        const code = error.error?.code;
        reject(new Error(`OpenAI Realtime returned an error${code && /^[a-z0-9_]+$/i.test(code) ? ` (${code})` : ''}.`));
      });
      connection.socket.addEventListener('close', () => {
        reject(new Error('OpenAI Realtime closed before sending a final transcript.'));
      }, { once: true });
      connection.socket.addEventListener('open', () => connection.send({
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: { input: {
            format: { type: 'audio/pcm', rate: OPENAI_LIVE_SAMPLE_RATE },
            transcription: { model: OPENAI_LIVE_TRANSCRIPTION_MODEL, languages },
            turn_detection: null
          } }
        }
      }), { once: true });
      connection.on('event', (event) => {
        if (event.type === 'session.updated' && !sent) {
          sent = true;
          void (async () => {
            for (let offset = 0; offset < pcm.length; offset += frameBytes) {
              replaySignal.throwIfAborted();
              connection.send({
                type: 'input_audio_buffer.append',
                audio: Buffer.from(pcm.subarray(offset, offset + frameBytes)).toString('base64')
              });
              await Bun.sleep(100);
            }
            replaySignal.throwIfAborted();
            connection.send({ type: 'input_audio_buffer.commit' });
          })().catch(reject);
        } else if (event.type === 'input_audio_buffer.committed') {
          committedId ??= event.item_id;
          checkFinal();
        } else if (event.type === 'conversation.item.input_audio_transcription.completed') {
          finals.set(event.item_id, event.transcript);
          checkFinal();
        } else if (event.type === 'conversation.item.input_audio_transcription.failed') {
          reject(new Error('OpenAI Realtime could not transcribe the committed audio.'));
        }
      });
      if (signal.aborted) abort();
    });
  } finally {
    stopped.abort();
    signal.removeEventListener('abort', abort);
    connection.close();
  }
}
